import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assetKindFor, listWorkspaceAssets, previewDocumentFile, trashAssets } from './assets.js'

describe('assets 产物中心扫描与预览', () => {
  it('按扩展名归类产物类型', () => {
    expect(assetKindFor('.PNG')).toBe('image')
    expect(assetKindFor('.mp4')).toBe('video')
    expect(assetKindFor('.docx')).toBe('document')
    expect(assetKindFor('.xlsx')).toBe('sheet')
    expect(assetKindFor('.pptx')).toBe('slides')
    expect(assetKindFor('.zip')).toBe('other')
  })

  it('扫描工作区 .haoyue/outputs 并去重、按时间倒序', async () => {
    const root = mkdtempSync(join(tmpdir(), 'haoyue-assets-'))
    const project = join(root, 'demo')
    const outputs = join(project, '.haoyue', 'outputs')
    mkdirSync(join(outputs, 'images'), { recursive: true })
    mkdirSync(join(outputs, 'documents'), { recursive: true })
    writeFileSync(join(outputs, 'images', 'a.png'), Buffer.from([1, 2, 3]))
    writeFileSync(join(outputs, 'documents', 'report.docx'), Buffer.from([4, 5]))
    try {
      const items = await listWorkspaceAssets([project, project, join(root, 'missing')])
      expect(items).toHaveLength(2)
      expect(items.map((item) => item.name).sort()).toEqual(['a.png', 'report.docx'])
      const png = items.find((item) => item.name === 'a.png')
      expect(png).toMatchObject({
        kind: 'image',
        workspace: project,
        workspaceName: 'demo',
        relativePath: join('images', 'a.png')
      })
      expect(png?.sizeBytes).toBe(3)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('trashAssets 批量移入回收站并记录失败项', async () => {
    const trashed: string[] = []
    const result = await trashAssets(['/a.png', '/b.docx'], {
      trashItem: async (path: string) => {
        if (path === '/b.docx') throw new Error('file in use')
        trashed.push(path)
      }
    })
    expect(trashed).toEqual(['/a.png'])
    expect(result.trashed).toEqual(['/a.png'])
    expect(result.failed).toEqual([{ path: '/b.docx', error: 'file in use' }])
  })

  it('文本文件预览返回原文，未知类型给出说明', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-preview-'))
    try {
      const txt = join(dir, 'note.md')
      writeFileSync(txt, '# 你好\n正文', 'utf8')
      const ok = await previewDocumentFile(txt)
      expect(ok).toMatchObject({ ok: true, kind: 'text', content: '# 你好\n正文' })
      const bin = join(dir, 'archive.bin')
      writeFileSync(bin, Buffer.from([1, 2]))
      const unsupported = await previewDocumentFile(bin)
      expect(unsupported.ok).toBe(false)
      expect(unsupported.error).toContain('暂不支持预览')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('docx 文件预览解析为 HTML', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-docx-'))
    try {
      const file = join(dir, 'demo.docx')
      const buffer = zipSync({
        'word/document.xml': strToU8(
          '<w:document><w:body><w:p><w:r><w:t>Hello 浩玥</w:t></w:r></w:p></w:body></w:document>'
        )
      })
      writeFileSync(file, Buffer.from(buffer))
      const result = await previewDocumentFile(file)
      expect(result).toMatchObject({ ok: true, kind: 'html' })
      expect(result.content).toContain('<p>Hello 浩玥</p>')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
