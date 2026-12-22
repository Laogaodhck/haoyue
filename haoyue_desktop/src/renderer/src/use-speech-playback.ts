import { onBeforeUnmount, ref } from 'vue'
import { isSpeechUnavailableError, loadPlayableAudio, synthesizeSpeech } from './speech-client'

/**
 * 消息朗读（豆包语音同源 TTS）：合成 → 播放，再次触发则停止。
 *
 * 音频元素与播放状态都收在这里：组件卸载时必须停掉正在播放的音频，
 * 否则整页切走后声音还在响。
 */
export function useSpeechPlayback(content: () => string) {
  const speaking = ref(false)
  const speakError = ref('')
  let audio: HTMLAudioElement | null = null

  onBeforeUnmount(() => {
    audio?.pause()
    audio = null
  })

  async function toggle(): Promise<void> {
    if (speaking.value) {
      audio?.pause()
      audio = null
      speaking.value = false
      return
    }
    const text = content()
    if (!text.trim()) return
    speakError.value = ''
    try {
      const { file } = await synthesizeSpeech(text)
      const player = await loadPlayableAudio(file)
      player.onended = () => {
        speaking.value = false
        audio = null
      }
      player.onerror = () => {
        speaking.value = false
        speakError.value = '播放失败'
        audio = null
      }
      audio = player
      speaking.value = true
      await player.play()
    } catch (error) {
      speaking.value = false
      speakError.value = isSpeechUnavailableError(error)
        ? '未配置语音服务（speech.apiKey）'
        : error instanceof Error
          ? error.message
          : '朗读失败'
    }
  }

  return { speaking, speakError, toggle }
}
