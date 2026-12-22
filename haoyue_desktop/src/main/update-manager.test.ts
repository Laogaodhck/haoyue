import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdateCheckResult } from '../shared/ipc.js'
import {
  createUpdateManager,
  normalizeReleaseNotes,
  normalizeUpdateChannel,
  readUpdatePrefs,
  writeUpdatePrefs
} from './update-manager.js'

function fakeUpdater() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let downloads = 0
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: false,
    allowPrerelease: false,
    channel: null as string | null,
    logger: null as unknown,
    downloads: () => downloads,
    emit(event: string, ...args: unknown[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args)
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return updater
    },
    async checkForUpdates() {
      updater.emit('checking-for-update')
      return null
    },
    async downloadUpdate() {
      downloads++
      updater.emit('download-progress', { percent: 42, transferred: 420, total: 1000 })
      updater.emit('update-downloaded', { version: '1.4.0', releaseNotes: '- 修复' })
      return []
    },
    quitAndInstall: () => undefined
  }
  return updater
}

describe('update-manager 状态机（注入假 autoUpdater）', () => {
  it('发现新版本自动下载、记录检查时间并可跳过版本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-updater-'))
    try {
      const fake = fakeUpdater()
      const statuses: Array<{ phase: string; lastCheckedAt?: string; progress?: number }> = []
      const manager = createUpdateManager({
        enabled: true,
        currentVersion: '1.3.49',
        prefsFile: join(dir, 'prefs.json'),
        autoCheckDelayMs: 0,
        loadAutoUpdater: () => fake,
        onStatus: (status) =>
          statuses.push({ phase: status.phase, lastCheckedAt: status.lastCheckedAt, progress: status.progress })
      })
      await manager.check()
      fake.emit('update-available', { version: '1.4.0', releaseNotes: '- 修复' })
      await Promise.resolve()
      await Promise.resolve()
      expect(fake.downloads()).toBe(1)
      expect(manager.getStatus().phase).toBe('downloaded')
      expect(manager.getStatus().canInstall).toBe(true)
      expect(manager.getStatus().lastCheckedAt).toBeTruthy()
      expect(statuses.some((entry) => entry.phase === 'downloading' && entry.progress === 42)).toBe(true)

      await manager.skipVersion('1.4.0')
      expect(manager.getStatus().skippedVersion).toBe('1.4.0')
      expect(readUpdatePrefs(join(dir, 'prefs.json')).skippedVersion).toBe('1.4.0')

      await manager.check()
      fake.emit('update-available', { version: '1.4.0' })
      expect(manager.getStatus().phase).toBe('idle')
      expect(manager.getStatus().message).toContain('已跳过版本')

      // 手动检查会忽略跳过版本并重新下载
      await manager.check({ manual: true })
      fake.emit('update-available', { version: '1.4.0' })
      await Promise.resolve()
      await Promise.resolve()
      expect(manager.getStatus().phase).toBe('downloaded')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('检查失败进入 error 并记录时间；切换通道同步到 updater', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-updater-'))
    try {
      const fake = fakeUpdater()
      const manager = createUpdateManager({
        enabled: true,
        currentVersion: '1.3.49',
        prefsFile: join(dir, 'prefs.json'),
        autoCheckDelayMs: 0,
        loadAutoUpdater: () => fake,
        onStatus: () => undefined
      })
      fake.checkForUpdates = async () => {
        throw new Error('network down')
      }
      await manager.check()
      expect(manager.getStatus().phase).toBe('error')
      expect(manager.getStatus().message).toContain('network down')
      expect(manager.getStatus().lastCheckedAt).toBeTruthy()

      fake.checkForUpdates = async () => null
      await manager.setChannel('beta')
      expect(fake.allowPrerelease).toBe(true)
      expect(fake.channel).toBe('beta')
      expect(manager.getStatus().channel).toBe('beta')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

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
    expect(
      normalizeReleaseNotes([
        { version: '1.4.0', note: '新增自动更新' },
        { version: '1.3.9', note: '修复' }
      ])
    ).toContain('新增自动更新')
    const long = normalizeReleaseNotes('x'.repeat(3000), 100)
    expect(long.length).toBeLessThanOrEqual(104)
    expect(long.endsWith('…')).toBe(true)
    expect(normalizeReleaseNotes(null)).toBe('')
  })
})

describe('update-manager Linux 检查模式', () => {
  it('发现新版本时标记 manualDownload 并引导前往 Releases', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-updater-linux-'))
    try {
      const manager = createUpdateManager({
        enabled: true,
        platform: 'linux',
        currentVersion: '1.3.49',
        prefsFile: join(dir, 'update-prefs.json'),
        autoCheckDelayMs: 0,
        onStatus: () => undefined,
        checkReleaseUpdate: async () => ({
          status: 'update',
          version: '1.4.0',
          url: 'https://github.com/Laogaodhck/haoyue/releases'
        })
      })
      const available = await manager.check({ manual: true })
      expect(available.phase).toBe('available')
      expect(available.latestVersion).toBe('1.4.0')
      expect(available.manualDownload).toBe(true)
      expect(available.canInstall).toBe(false)
      expect(available.message).toContain('Releases')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('已是最新 / 检查失败 / 跳过版本分支状态正确', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'haoyue-updater-linux-'))
    try {
      let next: UpdateCheckResult = {
        status: 'latest',
        version: '1.3.49',
        url: 'https://github.com/Laogaodhck/haoyue/releases'
      }
      const manager = createUpdateManager({
        enabled: true,
        platform: 'linux',
        currentVersion: '1.3.49',
        prefsFile: join(dir, 'update-prefs.json'),
        autoCheckDelayMs: 0,
        onStatus: () => undefined,
        checkReleaseUpdate: async () => next
      })
      expect((await manager.check()).phase).toBe('not-available')
      next = { status: 'unavailable', error: 'HTTP 503' }
      const failed = await manager.check()
      expect(failed.phase).toBe('error')
      expect(failed.message).toContain('503')
      next = { status: 'update', version: '1.4.0', url: 'https://github.com/Laogaodhck/haoyue/releases' }
      await manager.check()
      await manager.skipVersion('1.4.0')
      const skipped = await manager.check()
      expect(skipped.phase).toBe('idle')
      expect(skipped.message).toContain('已跳过')
      const manual = await manager.check({ manual: true })
      expect(manual.phase).toBe('available')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ooxml 文档预览', () => {
  const docx = zipSync({
    'word/document.xml': strToU8(
      '<w:document><w:body>' +
        '<w:p><w:r><w:t>第一段 &amp; 转义 &lt;b&gt;</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>章节标题</w:t></w:r></w:p>' +
        '</w:body></w:document>'
    )
  })
  const xlsx = zipSync({
    'xl/sharedStrings.xml': strToU8('<sst><si><t>名称</t></si><si><t>数值</t></si></sst>'),
    'xl/worksheets/sheet1.xml': strToU8(
      '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>' +
        '<row r="2"><c r="A2"><v>42</v></c><c r="C2" t="inlineStr"><is><t>备注</t></is></c></row>' +
        '</sheetData></worksheet>'
    )
  })
  const pptx = zipSync({
    'ppt/slides/slide1.xml': strToU8(
      '<p:sld><p:cSld><p:spTree><p:sp><p:txBody>' +
        '<a:p><a:r><a:t>封面标题</a:t></a:r></a:p>' +
        '<a:p><a:r><a:t>要点一</a:t></a:r></a:p>' +
        '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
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
