// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { MAX_IMAGE_BYTES, MAX_IMAGE_COUNT, useComposerAttachments } from './use-composer-attachments'
import type { ImageAttachment } from './types'

let seq = 0
beforeEach(() => {
  seq = 0
  vi.stubGlobal('crypto', { randomUUID: () => `id-${++seq}` })
})

function setup(supportsImages = true) {
  const notice = ref('')
  const api = useComposerAttachments({
    supportsImages: () => supportsImages,
    disabled: () => false,
    notice
  })
  return { ...api, notice }
}

function image(overrides: Partial<Omit<ImageAttachment, 'id'>> = {}): Omit<ImageAttachment, 'id'> {
  return {
    name: 'shot.png',
    mediaType: 'image/png',
    data: 'AAAA',
    sizeBytes: 1024,
    ...overrides
  }
}

describe('useComposerAttachments', () => {
  it('拒绝不支持的图片格式并给出提示', () => {
    const { addImages } = setup()
    const warning = addImages([image({ name: 'scan.tiff', mediaType: 'image/tiff' })])
    expect(warning).toContain('的格式暂不支持')
  })

  it('同一路径的图片只保留一份', () => {
    const { images, addImages } = setup()
    addImages([image({ path: 'C:/a/shot.png' })])
    addImages([image({ path: 'c:/a/shot.png' })])
    expect(images.value).toHaveLength(1)
  })

  it(`超过 ${MAX_IMAGE_COUNT} 张时截断并提示`, () => {
    const { images, addImages } = setup()
    addImages(
      Array.from({ length: MAX_IMAGE_COUNT + 2 }, (_, index) =>
        image({ name: `shot-${index}.png`, path: `C:/a/shot-${index}.png` })
      )
    )
    expect(images.value).toHaveLength(MAX_IMAGE_COUNT)
  })

  it('单张超过 10 MB 的图片不加入', () => {
    const { images, addImages } = setup()
    const warning = addImages([image({ name: 'huge.png', sizeBytes: MAX_IMAGE_BYTES + 1 })])
    expect(images.value).toHaveLength(0)
    expect(warning).toContain('超过 10 MB')
  })

  it('图片入列时把同路径的文件附件移除（互斥且不重复展示）', () => {
    const { files, images, addFileByPath, addImages } = setup()
    addFileByPath('C:/work/logo.png', 2048)
    expect(files.value).toHaveLength(1)

    const warning = addImages([image({ name: 'logo.png', path: 'c:/work/logo.png' })])
    expect(warning).not.toContain('logo.png')
    expect(images.value).toHaveLength(1)
    expect(files.value).toHaveLength(0)
  })

  it('已在图片卡片里的素材不会再作为文件重复添加', () => {
    const { files, images, addImages, addFileByPath } = setup()
    addImages([image({ path: 'C:/work/logo.png' })])
    expect(addFileByPath('C:/work/logo.png')).toBe(false)
    expect(files.value).toHaveLength(0)
    expect(images.value).toHaveLength(1)
  })

  it('切到不支持视觉的模型时，带路径的图片降级为文件附件', async () => {
    const { files, images, notice, addImages, onSupportsImagesChanged } = setup()
    addImages([
      image({ name: 'logo.png', path: 'C:/work/logo.png' }),
      image({ name: 'shot.png', path: 'C:/work/shot.png' })
    ])
    expect(images.value).toHaveLength(2)

    await onSupportsImagesChanged(false)
    expect(images.value).toHaveLength(0)
    expect(files.value.map((file) => file.name)).toEqual(['logo.png', 'shot.png'])
    expect(notice.value).toContain('已自动将图片转为文件附件')
  })

  it('纯截图（无本地路径）无法降级，保留并提示切换模型', async () => {
    const { images, notice, addImages, onSupportsImagesChanged } = setup()
    addImages([image({ name: 'paste.png' })])

    await onSupportsImagesChanged(false)
    expect(images.value).toHaveLength(1)
    expect(notice.value).toContain('请切换支持视觉的模型或移除纯截图')
  })

  it('支持视觉时选择图片文件直接进图片卡片', async () => {
    const { files, images, selectFiles } = setup()
    ;(window as unknown as { haoyue: unknown }).haoyue = {
      selectFiles: vi.fn(async () => ['C:/work/logo.png']),
      readFileBase64: vi.fn(async () => ({ mediaType: 'image/png', data: 'AAAA', sizeBytes: 1024 }))
    }

    await selectFiles()
    expect(images.value).toHaveLength(1)
    expect(files.value).toHaveLength(0)
  })

  it('不支持视觉时同一张图片走文件附件通道', async () => {
    const { files, images, selectFiles } = setup(false)
    ;(window as unknown as { haoyue: unknown }).haoyue = {
      selectFiles: vi.fn(async () => ['C:/work/logo.png']),
      readFileBase64: vi.fn(async () => ({ mediaType: 'image/png', data: 'AAAA', sizeBytes: 1024 }))
    }

    await selectFiles()
    expect(images.value).toHaveLength(0)
    expect(files.value.map((file) => file.extension)).toEqual(['png'])
  })
})
