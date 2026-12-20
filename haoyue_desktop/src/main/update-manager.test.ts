import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  normalizeReleaseNotes,
  normalizeUpdateChannel,
  readUpdatePrefs,
  writeUpdatePrefs
} from './update-manager.js'

describe('update-manager 纯逻辑', () => {
  it('通道只接受 stable / beta，其它值回退 stable', () => {
    expect(normalizeUpdateChannel('beta')).toBe('beta')
    expect(normalizeUpdateChannel('stable')).toBe('stable')
    expect(normalizeUpdateChannel('nightly')).toBe('stable')
    expect(normalizeUpdateChannel(undefined)).toBe('stable')
  })

  it('偏好读写可往返，损坏文件回退默认值', () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-updater-'))
    try {
      const file = join(dir, 'nested', 'update-prefs.json')
      expect(readUpdatePrefs(file)).toEqual({ channel: 'stable', skippedVersion: '' })
      writeUpdatePrefs(file, { channel: 'beta', skippedVersion: '1.4.0' })
      expect(readUpdatePrefs(file)).toEqual({ channel: 'beta', skippedVersion: '1.4.0' })
      writeFileSync(file, '{ broken json', 'utf8')
      expect(readUpdatePrefs(file)).toEqual({ channel: 'stable', skippedVersion: '' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('releaseNotes 支持字符串 / 版本数组并截断', () => {
    expect(normalizeReleaseNotes('  - 修复 A\n- 修复 B  ')).toBe('- 修复 A\n- 修复 B')
    expect(normalizeReleaseNotes([{ version: '1.4.0', note: '新增自动更新' }, { version: '1.3.9', note: '修复' }]))
      .toContain('新增自动更新')
    const long = normalizeReleaseNotes('x'.repeat(3000), 100)
    expect(long.length).toBeLessThanOrEqual(104)
    expect(long.endsWith('…')).toBe(true)
    expect(normalizeReleaseNotes(null)).toBe('')
  })
})

describe('ooxml 文档预览', () => {
  const docx = zipSync({
    'word/document.xml': strToU8(
      '<w:document><w:body>'
      + '<w:p><w:r><w:t>第一段 &amp; 转义 &lt;b&gt;</w:t></w:r></w:p>'
      + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>章节标题</w:t></w:r></w:p>'
      + '</w:body></w:document>'
    )
  })
  const xlsx = zipSync({
    'xl/sharedStrings.xml': strToU8('<sst><si><t>名称</t></si><si><t>数值</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8(
      '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
      + '<row r="2"><c r="A2"><v>42</v></c><c r="C2" t="inlineStr"><is><t>备注</t></is></c></row>'
      + '</sheetData></worksheet>'
    )
  })
  const pptx = zipSync({
    'ppt/slides/slide1.xml': strToU8(
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody>'
      + '<a:p><a:r><a:t>封面标题</a:t></a:r></a:p>'
      + '<a:p><a:r><a:t>要点一</a:t></a:r></a:p>'
      + '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
    )
  })

  it('docx 段落、标题与 HTML 转义正确', async () => {
    const { previewOfficeBuffer } = await import('./ooxml-preview.js')
    const preview = previewOfficeBuffer('.docx', docx)
    expect(preview.kind).toBe('html')
    expect(preview.content).toContain('<p>第一段 &amp; 转义 &lt;b&gt;</p>')
    expect(preview.content).toContain('<h1>章节标题</h1>')
    expect(preview.content).not.toContain('<b>转义')
  })

  it('xlsx 解析共享字符串、数字与列占位', async () => {
    const { previewOfficeBuffer } = await import('./ooxml-preview.js')
    const preview = previewOfficeBuffer('.xlsx', xlsx)
    expect(preview.content).toContain('<td>名称</td><td>数值</td>')
    expect(preview.content).toContain('<td>42</td><td></td><td>备注</td>')
    expect(preview.content).toContain('工作表 1')
  })

  it('pptx 按页提取标题与要点', async () => {
    const { previewOfficeBuffer } = await import('./ooxml-preview.js')
    const preview = previewOfficeBuffer('.pptx', pptx)
    expect(preview.content).toContain('幻灯片 1 / 1')
    expect(preview.content).toContain('<h5>封面标题</h5><p>要点一</p>')
  })

  it('损坏的压缩包给出可读错误', async () => {
    const { previewOfficeBuffer } = await import('./ooxml-preview.js')
    expect(() => previewOfficeBuffer('.docx', new Uint8Array([1, 2, 3, 4]))).toThrow(/无法解压文档/)
  })
})