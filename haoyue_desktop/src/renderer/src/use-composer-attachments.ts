import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'
import { getFileExtension } from './app-helpers'
import type { FileAttachment, ImageAttachment } from './types'

/**
 * 输入框的附件模型：图片卡片与文件切片的添加、去重、互斥、上限校验，
 * 以及选择文件 / 粘贴 / 拖拽三条入口和「模型是否支持视觉」切换时的升降级。
 *
 * 约束（沿用旧行为）：
 * - 同一份素材只能以图片或文件出现一次，加入任何一侧都会从另一侧移除；
 * - 图片上限 10 张、单张 10 MB、合计 40 MB，超限只提示不阻断已添加的项；
 * - 拖入/粘贴读不出图片内容时回退成文件附件。
 */
export const MAX_IMAGE_COUNT = 10
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024
export const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export interface ComposerAttachmentOptions {
  supportsImages: () => boolean
  disabled: () => boolean
  /** 提示区（与发送、优化提示词共用同一条提示）。 */
  notice: Ref<string>
}

export function useComposerAttachments(options: ComposerAttachmentOptions) {
  const images = ref<ImageAttachment[]>([])
  const files = ref<FileAttachment[]>([])
  const isDragOver = ref(false)
  const selectingFiles = ref(false)
  /** 拖拽提示：模板里目前是注释掉的，保留独立通道避免污染可见提示区。 */
  const dropNotice = ref('')

  function isImageFile(name: string, mediaType?: string): boolean {
    if (mediaType && mediaType.startsWith('image/')) return true
    const ext = getFileExtension(name).toLowerCase()
    return ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)
  }

  function imageUrl(image: ImageAttachment): string {
    return `data:${image.mediaType};base64,${image.data}`
  }

  /** 加入图片：返回合并后的提示文案（调用方写进提示区）。 */
  function addImages(candidates: Array<Omit<ImageAttachment, 'id'>>): string {
    const warnings: string[] = []
    let totalBytes = images.value.reduce((total, image) => total + image.sizeBytes, 0)
    for (const candidate of candidates) {
      // 联动互斥：如果在 files 里存在，立即移除，绝不重复展示
      if (candidate.path) {
        files.value = files.value.filter((file) => file.path.toLowerCase() !== candidate.path!.toLowerCase())
      } else {
        files.value = files.value.filter((file) => file.name.toLowerCase() !== candidate.name.toLowerCase())
      }

      const isDup = images.value.some(
        (img) =>
          (candidate.path && img.path && img.path.toLowerCase() === candidate.path.toLowerCase()) ||
          img.name === candidate.name
      )
      if (isDup) continue

      if (images.value.length >= MAX_IMAGE_COUNT) {
        warnings.push(`每条消息最多添加 ${MAX_IMAGE_COUNT} 张图片。`)
        break
      }
      if (!SUPPORTED_IMAGE_TYPES.has(candidate.mediaType)) {
        warnings.push(`${candidate.name} 的格式暂不支持。`)
        continue
      }
      if (candidate.sizeBytes > MAX_IMAGE_BYTES) {
        warnings.push(`${candidate.name} 超过 10 MB，未添加。`)
        continue
      }
      if (totalBytes + candidate.sizeBytes > MAX_TOTAL_IMAGE_BYTES) {
        warnings.push(`图片合计不能超过 40 MB，${candidate.name} 未添加。`)
        continue
      }
      images.value.push({ id: crypto.randomUUID(), ...candidate })
      totalBytes += candidate.sizeBytes
    }
    return [...new Set(warnings)].join(' ')
  }

  function addFileByPath(filePath: string, sizeBytes = 0): boolean {
    const path = filePath.trim()
    if (!path) return false
    const name = path.split(/[/\\]/).pop() || 'file'

    // 联动互斥：如果已在图片预览列表中，绝不重复作为文件展示
    if (
      images.value.some(
        (img) => img.path?.toLowerCase() === path.toLowerCase() || img.name.toLowerCase() === name.toLowerCase()
      )
    ) {
      return false
    }

    if (files.value.some((file) => file.path.toLowerCase() === path.toLowerCase())) return false
    files.value.push({
      id: crypto.randomUUID(),
      name,
      path,
      sizeBytes,
      extension: getFileExtension(name)
    })
    return true
  }

  function removeImage(id: string): void {
    images.value = images.value.filter((image) => image.id !== id)
    options.notice.value = ''
  }

  function removeFile(id: string): void {
    files.value = files.value.filter((file) => file.id !== id)
  }

  function clear(): void {
    images.value = []
    files.value = []
  }

  function readClipboardFile(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(reader.error ?? new Error('无法读取剪贴板图片。'))
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : ''
        const comma = result.indexOf(',')
        if (comma < 0) reject(new Error('剪贴板图片格式无效。'))
        else resolve(result.slice(comma + 1))
      }
      reader.readAsDataURL(file)
    })
  }

  function clipboardImageName(mediaType: string, index: number): string {
    const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1] || 'png'
    return `截图-${new Date().toLocaleString('sv-SE').replace(/[\s:]/g, '-')}-${index + 1}.${extension}`
  }

  function nativePathOf(file: File): string {
    return window.haoyue?.getPathForFile?.(file) || (file as unknown as { path?: string }).path || ''
  }

  async function selectFiles(): Promise<void> {
    if (options.disabled() || selectingFiles.value) return
    selectingFiles.value = true
    try {
      const paths = await window.haoyue.selectFiles()
      for (const path of paths) {
        const name = path.split(/[/\\]/).pop() || 'file'
        const isImg = isImageFile(name)
        if (isImg && options.supportsImages()) {
          const fileData = await window.haoyue.readFileBase64?.(path)
          if (fileData) {
            addImages([
              {
                name,
                mediaType: fileData.mediaType,
                data: fileData.data,
                sizeBytes: fileData.sizeBytes,
                path
              }
            ])
            continue
          }
        }
        addFileByPath(path)
      }
    } finally {
      selectingFiles.value = false
    }
  }

  async function handlePaste(event: ClipboardEvent): Promise<void> {
    const clipboardFiles = Array.from(event.clipboardData?.files ?? [])
    const clipboardItems = Array.from(event.clipboardData?.items ?? [])

    // 1. 优先提取剪贴板图片（截图或复制的图片对象）
    const imageItemFiles = clipboardItems
      .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null)

    let handledImage = false

    if (imageItemFiles.length > 0 && options.supportsImages()) {
      try {
        const candidates = await Promise.all(
          imageItemFiles.map(async (file, index) => {
            const nativePath = nativePathOf(file)
            return {
              name: file.name && file.name !== 'image.png' ? file.name : clipboardImageName(file.type, index),
              mediaType: file.type,
              data: await readClipboardFile(file),
              sizeBytes: file.size,
              path: nativePath || undefined
            }
          })
        )
        options.notice.value = addImages(candidates)
        handledImage = true
      } catch (error) {
        options.notice.value = error instanceof Error ? error.message : '无法读取剪贴板图片。'
      }
    }

    // 2. 提取剪贴板中的文件列表（如在文件管理器中复制的文件）
    let handledFile = false
    for (const file of clipboardFiles) {
      const isImg = isImageFile(file.name, file.type)

      // 如果此图片在步骤 1 中已经作为图片处理过，绝不重复作为文件添加
      if (isImg && options.supportsImages() && handledImage) continue

      const nativePath = nativePathOf(file)
      if (!nativePath) continue
      if (isImg && options.supportsImages()) {
        try {
          const data = await readClipboardFile(file)
          addImages([
            {
              name: file.name,
              mediaType: file.type || 'image/png',
              data,
              sizeBytes: file.size,
              path: nativePath
            }
          ])
          handledImage = true
        } catch {
          if (addFileByPath(nativePath, file.size)) handledFile = true
        }
      } else if (addFileByPath(nativePath, file.size)) {
        handledFile = true
      }
    }

    if (handledImage || handledFile) event.preventDefault()
  }

  function handleDragEnter(): void {
    if (options.disabled()) return
    isDragOver.value = true
  }

  function handleDragOver(event: DragEvent): void {
    if (options.disabled()) return
    event.preventDefault()
    isDragOver.value = true
  }

  function handleDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null
    if (!related || !(event.currentTarget as Node)?.contains(related)) {
      isDragOver.value = false
    }
  }

  async function handleDrop(event: DragEvent): Promise<void> {
    event.preventDefault()
    isDragOver.value = false
    if (options.disabled()) return
    const droppedFiles = Array.from(event.dataTransfer?.files ?? [])
    if (droppedFiles.length === 0) return

    let addedFileCount = 0
    let addedImageCount = 0

    for (const file of droppedFiles) {
      const nativePath = nativePathOf(file)
      const isImg = isImageFile(file.name, file.type)

      if (isImg && options.supportsImages()) {
        // 图片格式且当前模型支持视觉：只作为图片卡片添加
        try {
          const data = await readClipboardFile(file)
          const mediaType =
            file.type ||
            (file.name.toLowerCase().endsWith('.jpg') || file.name.toLowerCase().endsWith('.jpeg')
              ? 'image/jpeg'
              : 'image/png')
          const warning = addImages([
            {
              name: file.name,
              mediaType,
              data,
              sizeBytes: file.size,
              path: nativePath || undefined
            }
          ])
          if (warning) options.notice.value = warning
          else addedImageCount++
        } catch {
          // 读取图片内容失败时回退为普通文件
          if (nativePath && addFileByPath(nativePath, file.size)) addedFileCount++
        }
      } else if (nativePath && addFileByPath(nativePath, file.size)) {
        addedFileCount++
      }
    }

    const notices: string[] = []
    if (addedImageCount > 0) notices.push(`已添加 ${addedImageCount} 张图片`)
    if (addedFileCount > 0) notices.push(`已附加 ${addedFileCount} 个文件`)
    if (notices.length > 0) {
      dropNotice.value = notices.join('，')
      window.setTimeout(() => {
        dropNotice.value = ''
      }, 3000)
    }
  }

  /**
   * Tauri 壳专用：系统拖入的文件没有 HTML5 Drop 事件，只有原生拖放给出的绝对路径列表。
   * 与 selectFiles 同语义：支持的图片走图片卡片（读 base64），其余按路径加入文件附件。
   */
  async function addDroppedPaths(paths: string[]): Promise<void> {
    if (options.disabled() || paths.length === 0) return
    let addedFileCount = 0
    let addedImageCount = 0
    const warnings: string[] = []

    for (const path of paths) {
      const name = path.split(/[/\\]/).pop() || 'file'
      if (isImageFile(name) && options.supportsImages()) {
        const fileData = await window.haoyue?.readFileBase64?.(path)
        if (fileData) {
          const warning = addImages([
            {
              name,
              mediaType: fileData.mediaType,
              data: fileData.data,
              sizeBytes: fileData.sizeBytes,
              path
            }
          ])
          if (warning) warnings.push(warning)
          else addedImageCount++
          continue
        }
      }
      if (addFileByPath(path)) addedFileCount++
    }

    const notices: string[] = []
    if (warnings.length > 0) notices.push(warnings.join(' '))
    if (addedImageCount > 0) notices.push(`已添加 ${addedImageCount} 张图片`)
    if (addedFileCount > 0) notices.push(`已附加 ${addedFileCount} 个文件`)
    if (notices.length > 0) {
      dropNotice.value = notices.join('，')
      window.setTimeout(() => {
        dropNotice.value = ''
      }, 3000)
    }
  }

  // Tauri 壳没有 Electron 的 getPathForFile，改为订阅主进程原生拖放事件（仅 Tauri 桥接提供该扩展）。
  const onDropFiles = (
    window as unknown as {
      haoyue?: { onDropFiles?: (listener: (paths: string[]) => void) => Promise<() => void> }
    }
  ).haoyue?.onDropFiles
  if (typeof onDropFiles === 'function') {
    let disposed = false
    let disposeDrop: (() => void) | null = null
    void onDropFiles((paths) => {
      void addDroppedPaths(paths)
    })
      .then((dispose) => {
        if (disposed) dispose()
        else disposeDrop = dispose
      })
      .catch(() => undefined)
    if (getCurrentScope()) {
      onScopeDispose(() => {
        disposed = true
        disposeDrop?.()
        disposeDrop = null
      })
    }
  }

  /** 模型切到不支持视觉：带本地路径的图片降级为文件，纯截图留提示。 */
  async function onSupportsImagesChanged(supported: boolean): Promise<void> {
    if (!supported) {
      if (images.value.length === 0) return
      const remainingImages: ImageAttachment[] = []
      const demoted: ImageAttachment[] = []
      for (const image of images.value) {
        if (image.path) demoted.push(image)
        else remainingImages.push(image)
      }
      // 先从图片列表摘掉再转文件：addFileByPath 会排除「已在图片卡片里的同路径素材」，
      // 反过来的话每一张都会被自己挡住，降级实际不落地。
      images.value = remainingImages
      for (const image of demoted) addFileByPath(image.path!, image.sizeBytes)
      if (remainingImages.length > 0) {
        options.notice.value = '当前模型不支持图片理解，请切换支持视觉的模型或移除纯截图。'
      } else {
        options.notice.value = '当前模型不支持视觉理解，已自动将图片转为文件附件供模型调用处理。'
        window.setTimeout(() => {
          if (options.notice.value.startsWith('当前模型不支持视觉理解')) options.notice.value = ''
        }, 3500)
      }
      return
    }

    // 模型切到支持视觉：文件里的图片升格回图片卡片
    if (files.value.length === 0) return
    const remainingFiles: FileAttachment[] = []
    for (const file of files.value) {
      if (isImageFile(file.name)) {
        const fileData = await window.haoyue?.readFileBase64?.(file.path)
        if (fileData) {
          addImages([
            {
              name: file.name,
              mediaType: fileData.mediaType,
              data: fileData.data,
              sizeBytes: fileData.sizeBytes,
              path: file.path
            }
          ])
          continue
        }
      }
      remainingFiles.push(file)
    }
    files.value = remainingFiles
    if (options.notice.value.startsWith('当前模型不支持图片理解')) options.notice.value = ''
  }

  return {
    images,
    files,
    isDragOver,
    selectingFiles,
    dropNotice,
    isImageFile,
    imageUrl,
    addImages,
    addFileByPath,
    removeImage,
    removeFile,
    clear,
    selectFiles,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    onSupportsImagesChanged
  }
}
