import { strFromU8, unzipSync } from 'fflate'

/**
 * 应用内文档预览：把 Office Open XML（docx / xlsx / pptx）解析为可直接渲染的安全 HTML。
 *
 * 实现约束：
 * - 全部文本节点在拼 HTML 前做实体转义，解析结果不包含文档里的任何原始标签/脚本；
 * - 只读取正文所需的最小部件（document.xml / sharedStrings.xml / worksheets / slides），
 *   200 MB 级文档也只解压这几个小文件；
 * - 解析失败返回友好错误，不抛出到 IPC 层。
 */

export type OfficeExtension = '.docx' | '.xlsx' | '.pptx'

export interface OfficePreview {
  kind: 'html'
  content: string
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeFromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function safeFromCodePoint(code: number): string {
  try {
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  } catch {
    return ''
  }
}

/** 取某个 zip 部件的 UTF-8 文本（部件不存在时返回 null）。 */
function readPart(files: Record<string, Uint8Array>, name: string): string | null {
  const data = files[name]
  return data ? strFromU8(data) : null
}

function extractTextRuns(xml: string, tagPattern: RegExp): string {
  let text = ''
  let match: RegExpExecArray | null
  while ((match = tagPattern.exec(xml)) !== null) {
    text += decodeXmlEntities(match[1] ?? '')
  }
  return text
}

// ---------- DOCX ----------

export function previewDocx(files: Record<string, Uint8Array>): OfficePreview {
  const xml = readPart(files, 'word/document.xml')
  if (!xml) throw new Error('docx 缺少 word/document.xml，文件可能已损坏')
  const paragraphs = xml.match(/<w:p[ >][\s\S]*?<\/w:p>/g) ?? []
  const out: string[] = []
  let count = 0
  for (const paragraph of paragraphs) {
    if (count > 4000) {
      out.push('<p class="ooxml-truncated">…文档过长，已截断预览</p>')
      break
    }
    const styleMatch = /<w:pStyle\s+w:val="([^"]+)"/.exec(paragraph)
    const style = (styleMatch?.[1] ?? '').toLowerCase()
    const text = extractTextRuns(paragraph, /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g).trim()
    if (!text) {
      continue
    }
    count++
    const heading = /^heading\s*([1-6])$/.exec(style) ?? /^(\d)$/.exec(style)
    if (heading) {
      const level = Math.min(6, Math.max(1, Number.parseInt(heading[1] ?? '2', 10)))
      out.push(`<h${level}>${escapeHtml(text)}</h${level}>`)
    } else if (style.includes('title')) {
      out.push(`<h1>${escapeHtml(text)}</h1>`)
    } else {
      out.push(`<p>${escapeHtml(text)}</p>`)
    }
  }
  if (out.length === 0) out.push('<p class="ooxml-empty">（文档没有可提取的文字内容）</p>')
  return { kind: 'html', content: out.join('\n') }
}

// ---------- XLSX ----------

function columnIndex(cellRef: string): number {
  const letters = /^([A-Z]+)/i.exec(cellRef)?.[1]?.toUpperCase() ?? ''
  let index = 0
  for (const ch of letters) index = index * 26 + (ch.charCodeAt(0) - 64)
  return Math.max(0, index - 1)
}

function parseSharedStrings(xml: string | null): string[] {
  if (!xml) return []
  const items = xml.match(/<si>[\s\S]*?<\/si>/g) ?? []
  return items.map((item) => extractTextRuns(item, /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g))
}

export function previewXlsx(files: Record<string, Uint8Array>): OfficePreview {
  const sheetNames = Object.keys(files)
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((left, right) => {
      const l = Number(/sheet(\d+)/.exec(left)?.[1] ?? 0)
      const r = Number(/sheet(\d+)/.exec(right)?.[1] ?? 0)
      return l - r
    })
  if (sheetNames.length === 0) throw new Error('xlsx 缺少工作表数据，文件可能已损坏')
  const shared = parseSharedStrings(readPart(files, 'xl/sharedStrings.xml'))
  const sections: string[] = []
  sheetNames.slice(0, 12).forEach((name, sheetIndex) => {
    const xml = readPart(files, name) ?? ''
    const rows = xml.match(/<row[ >][\s\S]*?<\/row>/g) ?? []
    const html: string[] = []
    let rowCount = 0
    for (const row of rows) {
      if (rowCount >= 300) {
        html.push('<tr><td class="ooxml-truncated">…其余行已截断</td></tr>')
        break
      }
      const cells = row.match(/<c(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/c>)/g) ?? []
      if (cells.length === 0) continue
      const cellsByCol = new Map<number, string>()
      let maxCol = 0
      for (const cell of cells) {
        const refMatch = /r="([A-Z]+\d+)"/i.exec(cell)
        const typeMatch = /t="([^"]+)"/.exec(cell)
        const col = refMatch ? columnIndex(refMatch[1] ?? 'A1') : maxCol
        const type = typeMatch?.[1] ?? 'n'
        let value = ''
        if (type === 's') {
          const rawIndex = /<v>\s*(\d+)\s*<\/v>/.exec(cell)?.[1]
          value = rawIndex !== undefined ? (shared[Number.parseInt(rawIndex, 10)] ?? '') : ''
        } else if (type === 'inlineStr') {
          value = extractTextRuns(cell, /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)
        } else {
          value = extractTextRuns(cell, /<v>([\s\S]*?)<\/v>/g)
        }
        if (col > 60) continue
        cellsByCol.set(col, value)
        maxCol = Math.max(maxCol, col + 1)
      }
      if (maxCol === 0) continue
      const cellsHtml: string[] = []
      for (let col = 0; col < Math.min(maxCol, 61); col++) {
        cellsHtml.push(`<td>${escapeHtml(cellsByCol.get(col) ?? '')}</td>`)
      }
      html.push(`<tr>${cellsHtml.join('')}</tr>`)
      rowCount++
    }
    sections.push(
      `<h4>工作表 ${sheetIndex + 1}${sheetNames.length > 1 ? `（${sheetIndex + 1}/${sheetNames.length}）` : ''}</h4>` +
        `<div class="ooxml-table-wrap"><table class="ooxml-table">${html.join('') || '<tr><td class="ooxml-empty">（空工作表）</td></tr>'}</table></div>`
    )
  })
  return { kind: 'html', content: sections.join('\n') }
}

// ---------- PPTX ----------

export function previewPptx(files: Record<string, Uint8Array>): OfficePreview {
  const slides = Object.keys(files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((left, right) => {
      const l = Number(/slide(\d+)/.exec(left)?.[1] ?? 0)
      const r = Number(/slide(\d+)/.exec(right)?.[1] ?? 0)
      return l - r
    })
  if (slides.length === 0) throw new Error('pptx 缺少幻灯片数据，文件可能已损坏')
  const out: string[] = []
  slides.slice(0, 120).forEach((name, index) => {
    const xml = readPart(files, name) ?? ''
    const paragraphs = xml.match(/<a:p>[\s\S]*?<\/a:p>/g) ?? []
    const lines = paragraphs
      .map((paragraph) => extractTextRuns(paragraph, /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g).trim())
      .filter(Boolean)
      .map((line, lineIndex) => (lineIndex === 0 ? `<h5>${escapeHtml(line)}</h5>` : `<p>${escapeHtml(line)}</p>`))
    out.push(
      `<section class="ooxml-slide"><div class="ooxml-slide-index">幻灯片 ${index + 1} / ${slides.length}</div>${lines.join('') || '<p class="ooxml-empty">（此页没有文字）</p>'}</section>`
    )
  })
  return { kind: 'html', content: out.join('\n') }
}

/** 按扩展名分发预览；.docx/.xlsx/.pptx 之外的 Office 旧格式不支持。 */
export function previewOfficeBuffer(extension: string, buffer: Uint8Array): OfficePreview {
  const ext = extension.toLowerCase()
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(buffer, {
      // 只解压需要的部件，避免超大嵌入图片/视频吃内存。
      filter: (file) =>
        file.name === 'word/document.xml' ||
        file.name === 'xl/sharedStrings.xml' ||
        /^xl\/worksheets\/sheet\d+\.xml$/.test(file.name) ||
        /^ppt\/slides\/slide\d+\.xml$/.test(file.name)
    })
  } catch {
    throw new Error('无法解压文档：文件不是有效的 Office 文档或已损坏')
  }
  if (ext === '.docx') return previewDocx(files)
  if (ext === '.xlsx') return previewXlsx(files)
  if (ext === '.pptx') return previewPptx(files)
  throw new Error(`不支持的文档类型：${ext}`)
}
