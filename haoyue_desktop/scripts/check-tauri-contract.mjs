#!/usr/bin/env node
// Tauri 命令契约守卫：
// 1. main.rs 的 generate_handler! 中每个命令都必须在 src/commands/*.rs 中实现且不重复；
// 2. tauri-bridge.ts 中每个 invoke('cmd') 都必须已在 generate_handler! 注册。
// 这是不引入 tauri-specta 增量依赖的前提下，拦截「前端调用了不存在的命令」与
// 「删了 Rust 命令忘改 generate_handler!」两类漂移的最小 CI 门禁。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const mainRs = readFileSync(join(root, 'src-tauri/src/main.rs'), 'utf8')
const handlerBlock = mainRs.match(/tauri::generate_handler!\[([\s\S]*?)\]/)?.[1] ?? ''
const registered = [...handlerBlock.matchAll(/commands::([a-z0-9_]+)/g)].map((m) => m[1])

const commandsDir = join(root, 'src-tauri/src/commands')
const implemented = new Map()
for (const name of readdirSync(commandsDir)) {
  const path = join(commandsDir, name)
  if (!statSync(path).isFile() || !name.endsWith('.rs')) continue
  const source = readFileSync(path, 'utf8')
  for (const match of source.matchAll(
    /#\[tauri::command\]\s*(?:#\[[^\]]*\]\s*)*pub\s+(?:async\s+)?fn\s+([a-z0-9_]+)/g
  )) {
    const command = match[1]
    if (implemented.has(command)) {
      console.error(`Tauri 命令重复实现：${command}（${implemented.get(command)} 与 ${name}）`)
      process.exitCode = 1
    }
    implemented.set(command, name)
  }
}

const registeredSet = new Set(registered)
if (registeredSet.size !== registered.length) {
  const seen = new Set()
  for (const command of registered) {
    if (seen.has(command)) {
      console.error(`generate_handler! 重复注册：${command}`)
      process.exitCode = 1
    }
    seen.add(command)
  }
}

for (const command of registered) {
  if (!implemented.has(command)) {
    console.error(`generate_handler! 注册了未实现的命令：${command}`)
    process.exitCode = 1
  }
}

for (const [command] of implemented) {
  if (!registeredSet.has(command)) {
    console.error(`已实现但未注册到 generate_handler!：${command}（${implemented.get(command)}）`)
    process.exitCode = 1
  }
}

const bridgeSource = readFileSync(
  join(root, 'src/renderer/src/desktop/tauri-bridge.ts'),
  'utf8'
)
const bridgeCommands = new Set(
  [...bridgeSource.matchAll(/invoke(?:<[^>]*>)?\(\s*['"]([a-z0-9_]+)['"]/g)].map((m) => m[1])
)
for (const command of bridgeCommands) {
  if (!registeredSet.has(command)) {
    console.error(`tauri-bridge.ts 调用了未注册的命令：${command}`)
    process.exitCode = 1
  }
}

if (!process.exitCode) {
  console.log(
    `Tauri 命令契约一致：${registered.length} 个已注册命令，${bridgeCommands.size} 个桥接 invoke，${implemented.size} 个实现`
  )
}
