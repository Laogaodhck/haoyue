import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { AssetItem, AssetKind, AssetTrashResult, DocumentPreviewResult } from '../shared/ipc.js'
import { previewOfficeBuffer } from './ooxml-preview.js'

/** 产物中心（Asset Hub）：扫描各工作区 `.haoyue/outputs` 下的生成物，并提供预览/回收站清理。 */

const OUTPUT_SUBDIR = ['.haoyue', 'outputs']
const MAX_SCAN_DEPTH = 4
const MAX_ASSETS = 3000
const MAX_OFFICE_PREVIEW_BYTES = 60 * 1024 * 1024
const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024
const MAX_TEXT_PREVIEW_CHARS = 200_000

const KIND_TABLE: Record<string, AssetKind> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.bmp': 'image',
  '.mp4': 'video',
  '.webm': 'video',
  '.mov': 'video',
  '.m4v': 'video',
  '.mkv': 'video',
  '.docx': 'document',
  '.doc': 'document',
  '.pdf': 'document',
  '.md': 'document',
  '.txt': 'document',
  '.rtf': 'document',
  '.xlsx': 'sheet',
  '.xls': 'sheet',
  '.csv': 'sheet',
  '.pptx': 'slides',
  '.ppt': 'slides',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.ogg': 'audio',
  '.m4a': 'audio',
  '.flac': 'audio',
  '.opus': 'audio'
}

export function assetKindFor(extension: string): AssetKind {
  return KIND_TABLE[extension.toLowerCase()] ?? 'other'
}

async function collectFiles(dir: string, depth: number, found: string[]): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || found.length >= MAX_ASSETS) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (found.length >= MAX_ASSETS) return
    if (entry.isSymbolicLink()) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(full, depth + 1, found)
    } else if (entry.isFile()) {
      found.push(full)
    }
  }
}

/** 扫描给定根目录（工作区/用户目录）下的 `.haoyue/outputs`，返回按修改时间倒序的资产列表。 */
export async function listWorkspaceAssets(roots: string[]): Promise<AssetItem[]> {
  const items: AssetItem[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue
    const outputsDir = join(root, ...OUTPUT_SUBDIR)
    const files: string[] = []
    await collectFiles(outputsDir, 0, files)
    for (const file of files) {
      if (seen.has(file)) continue
      seen.add(file)
      try {
        const info = await stat(file)
        if (!info.isFile()) continue
        const extension = extname(file).toLowerCase()
        items.push({
          path: file,
          workspace: root,
          workspaceName: basename(root) || root,
          name: basename(file),
          kind: assetKindFor(extension),
          extension,
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
          relativePath: file.slice(outputsDir.length).replace(/^[\\/]+/, '')
        })
      } catch {
        /* 扫描期间文件被删除：跳过 */
      }
    }
  }
  items.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
  return items
}

export interface TrashLike {
  trashItem(path: string): Promise<void>
}

/** 把指定文件移入系统回收站；不存在的文件记为失败但不中断批量操作。 */
export async function trashAssets(paths: string[], bin: TrashLike): Promise<AssetTrashResult> {
  const trashed: string[] = []
  const failed: Array<{ path: string; error: string }> = []
  for (const path of paths) {
    try {
      await bin.trashItem(path)
      trashed.push(path)
    } catch (error) {
      failed.push({ path, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { trashed, failed }
}

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.csv',
  '.tsv',
  '.log',
  '.xml',
  '.yaml',
  '.yml',
  '.ini',
  '.toml',
  '.html',
  '.htm',
  '.py',
  '.cs',
  '.ts',
  '.js',
  '.sql',
  '.css'
])

/** 文档预览入口：Office OOXML 解析成 HTML，文本类返回原文，其余类型给出可展示说明。 */
export async function previewDocumentFile(path: string): Promise<DocumentPreviewResult> {
  const extension = extname(path).toLowerCase()
  try {
    const info = await stat(path)
    if (!info.isFile()) return { ok: false, kind: 'text', content: '', error: '目标不是文件' }
    if (extension === '.docx' || extension === '.xlsx' || extension === '.pptx') {
      if (info.size > MAX_OFFICE_PREVIEW_BYTES) {
        return { ok: false, kind: 'text', content: '', error: '文档超过 60 MB，已跳过应用内预览' }
      }
      const buffer = await readFile(path)
      const preview = previewOfficeBuffer(extension, new Uint8Array(buffer))
      return { ok: true, kind: preview.kind, content: preview.content }
    }
    if (TEXT_EXTENSIONS.has(extension)) {
      if (info.size > MAX_TEXT_PREVIEW_BYTES) {
        return { ok: false, kind: 'text', content: '', error: '文本文件超过 1 MB，请使用系统默认程序打开' }
      }
      const text = await readFile(path, 'utf8')
      return {
        ok: true,
        kind: 'text',
        content: text.length > MAX_TEXT_PREVIEW_CHARS ? `${text.slice(0, MAX_TEXT_PREVIEW_CHARS)}\n…（已截断）` : text
      }
    }
    if (extension === '.pdf') {
      return { ok: false, kind: 'text', content: '', error: 'PDF 暂不支持应用内解析，请点击「系统打开」查看' }
    }
    return {
      ok: false,
      kind: 'text',
      content: '',
      error: `暂不支持预览 ${extension || '该类型'} 文件，请使用系统默认程序打开`
    }
  } catch (error) {
    return { ok: false, kind: 'text', content: '', error: error instanceof Error ? error.message : String(error) }
  }
}
