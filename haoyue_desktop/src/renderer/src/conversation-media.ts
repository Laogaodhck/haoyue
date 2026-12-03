/**
 * 消息正文里内联媒体产物的识别（.haoyue/outputs 下的视频/音频以绝对路径出现）。
 * 纯字符串处理：给出一条消息里最多 N 个去重路径，读取数据的动作留给调用方。
 */
const MEDIA_PATH_RE = /([A-Za-z]:\\[^"'<>|?*\r\n]+?\.(?:mp4|webm|mov|m4v|mp3|wav|ogg|opus|m4a|flac))/gi
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|opus|m4a|flac)$/i

/** 去掉路径后紧跟的标点（中文逗号/句号、右括号等），避免把正文当扩展名。 */
export function cleanMediaPath(raw: string): string {
  return raw.replace(/[)\]}，。、；;：:\s]+$/g, '')
}

export function isAudioPath(path: string): boolean {
  return AUDIO_EXT_RE.test(path)
}

export function collectMediaPaths(content: string | undefined, limit = 4): string[] {
  if (!content) return []
  const seen = new Set<string>()
  const paths: string[] = []
  const re = new RegExp(MEDIA_PATH_RE.source, 'gi')
  for (const match of content.matchAll(re)) {
    const path = cleanMediaPath(match[1] ?? '')
    if (!path || seen.has(path)) continue
    seen.add(path)
    paths.push(path)
    if (paths.length >= limit) break
  }
  return paths
}
