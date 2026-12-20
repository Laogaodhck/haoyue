import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 组件体积守门：单文件组件超过 2000 行说明它承担了多个正交职责，
 * 应在合并前拆出面板/组合式函数，而不是继续往上堆。
 */
// 2026-12-20：App.vue 从 1974 行拆出 conversation-view / v-measure / use-global-shortcuts 后降至 ~1764，
// 预算同步下调到 1850 形成持续压力（只降不升）。
const LINE_BUDGET = 1850
// 样式表此前完全没有护栏：components 有 2000 行硬顶，而单文件 styles.css 已经长到 8.5k 行，
// 「往哪儿加样式」没有任何压力。这里给一个只降不升的水位（当前 8.5k → 9k），
// 超线说明该按域拆 css 或把样式收回组件 scoped 块，而不是继续追加。
const CSS_BUDGET = 9000
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TARGETS = ['src/renderer/src', 'src/main']

async function collect(directory, extension, found = []) {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await collect(path, extension, found)
    else if (entry.name.endsWith(extension)) found.push(path)
  }
  return found
}

const offenders = []
const measured = []
for (const target of TARGETS) {
  for (const file of await collect(join(ROOT, target), '.vue')) {
    const lines = (await readFile(file, 'utf8')).split('\n').length
    measured.push([relative(ROOT, file), lines])
    if (lines > LINE_BUDGET) offenders.push([relative(ROOT, file), lines])
  }
}

const cssOffenders = []
for (const target of TARGETS) {
  for (const file of await collect(join(ROOT, target), '.css')) {
    const lines = (await readFile(file, 'utf8')).split('\n').length
    measured.push([relative(ROOT, file), lines])
    if (lines > CSS_BUDGET) cssOffenders.push([relative(ROOT, file), lines])
  }
}

measured.sort((left, right) => right[1] - left[1])
console.log(`Largest components (budget ${LINE_BUDGET} lines, css ${CSS_BUDGET} lines):`)
for (const [file, lines] of measured.slice(0, 5)) console.log(`  ${lines.toString().padStart(5)}  ${file}`)

if (offenders.length > 0) {
  console.error(`\n${offenders.length} component(s) exceed the ${LINE_BUDGET}-line budget:`)
  for (const [file, lines] of offenders) console.error(`  ${lines}  ${file}`)
  process.exitCode = 1
}

if (cssOffenders.length > 0) {
  console.error(`\n${cssOffenders.length} stylesheet(s) exceed the ${CSS_BUDGET}-line budget:`)
  for (const [file, lines] of cssOffenders) console.error(`  ${lines}  ${file}`)
  process.exitCode = 1
}
