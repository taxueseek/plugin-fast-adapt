// lib/codemod.mjs —— 确定性代码与包面自动修补引擎（纯函数计划 + 备份落盘）。
import fs from 'node:fs'
import path from 'node:path'
import { prepareLexicalView } from './scanner.mjs'
import { FUNC_PLUGIN_EXPORTS, collectEntryExports } from './standards.mjs'
import { planPeerFix } from './peer-fix.mjs'
import { NO_BACKUP, backupBeforeWrite } from './backup.mjs'

export const CODEMOD_RULES = [
  { id: 'loader-entry-shape', title: '修复 Loader 入口导出面（移除非法 export default 或收回多余导出）', severity: 'HIGH', safety: 'SAFE', description: '入口具名四件套旁若混用 export default 会导致 Loader 丢失命名空间；多余值导出应收为模块私有。' },
  { id: 'top-level-await', title: '封装模块顶层 await', severity: 'MEDIUM', safety: 'SAFE', description: '将顶层缩进为 0 的 await 语句封装入异步立即执行函数或生命周期，避免阻塞模块同步求值。' },
  { id: 'peer-deps', title: '包面宿主核心包迁移至 peerDependencies', severity: 'HIGH', safety: 'SAFE', description: '把 dependencies 里的 cordis / schemastery / @deepseek-ai/dsh 挪进 peerDependencies，防止多实例污染。' },
]

export function fixLoaderEntryShape(source) {
  const { code, mask, lineOf } = prepareLexicalView(source)
  const collected = collectEntryExports(code, mask, lineOf)
  const names = collected.values.map((v) => v.name)
  if (!FUNC_PLUGIN_EXPORTS.every((n) => names.includes(n))) return { source, transforms: [] }
  const transforms = [], lines = source.split('\n')

  if (collected.hasDefault) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (/^[ \t]*export\s+default\s+(class|function\*?)\s+([A-Za-z_$][\w$]*)/.test(line)) {
        const after = line.replace(/^[ \t]*export\s+default\s+/, '')
        transforms.push({ rule: 'loader-entry-shape', line: i + 1, description: '将 export default class/function 转换为内部声明，保留类/函数定义并消除 Loader 命名空间覆盖', before: line, after })
        lines[i] = after
      } else if (/^[ \t]*export\s+default\b/.test(line)) {
        const after = `// [codemod:loader-entry-shape] 移除与四件套冲突的默认导出: ${line.trim()}`
        transforms.push({ rule: 'loader-entry-shape', line: i + 1, description: '移除四件套旁的 export default 导出，防止 Loader 丢弃具名命名空间', before: line, after })
        lines[i] = after
      }
    }
  }
  for (const v of collected.values.filter((x) => !FUNC_PLUGIN_EXPORTS.includes(x.name))) {
    const idx = v.line - 1
    if (idx < 0 || idx >= lines.length) continue
    const line = lines[idx]
    if (new RegExp(`^[ \\t]*export\\s+(?:async\\s+)?(?:const|let|var|function\\*?|class)\\s+${v.name}\\b`).test(line)) {
      const after = line.replace(/^([ \t]*)export\s+/, '$1')
      transforms.push({ rule: 'loader-entry-shape', line: v.line, description: `将多余的值导出「${v.name}」收回为模块内部私有声明`, before: line, after })
      lines[idx] = after
    }
  }
  return { source: lines.join('\n'), transforms }
}

export function fixTopLevelAwait(source) {
  const lines = source.split('\n'), transforms = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^(await\s|for\s+await\s|await\s+using\s)/.test(line)) {
      const after = `// [codemod:top-level-await] 顶层 await 封装:\nvoid (async () => {\n  ${line}\n})()`
      transforms.push({ rule: 'top-level-await', line: i + 1, description: '将缩进为 0 的顶层 await 封装进立即执行异步函数，避免模块求值时同步阻塞', before: line, after })
      lines[i] = after
    }
  }
  return { source: lines.join('\n'), transforms }
}

export function planCodemods(pluginDir, { files = null, pkg = null, rules = null } = {}) {
  const active = new Set(rules || CODEMOD_RULES.map((r) => r.id))
  const transforms = [], filesToWrite = {}
  let moves = []
  if (active.has('peer-deps') && pkg) {
    const peerPlan = planPeerFix(pkg)
    if (peerPlan.moves?.length) { moves = peerPlan.moves; filesToWrite['package.json'] = peerPlan.files['package.json'] }
  }
  if (files?.length) {
    const entryRel = ['lib/index.js', 'lib/index.mjs', 'src/index.ts', 'src/index.tsx', 'index.js'].find((c) => files.some((f) => f.file === c)) || null
    for (const { file, source } of files) {
      let cur = source
      const ft = []
      if (active.has('loader-entry-shape') && entryRel && file === entryRel) {
        const r = fixLoaderEntryShape(cur)
        if (r.transforms.length) { ft.push(...r.transforms.map((t) => ({ ...t, file }))); cur = r.source }
      }
      if (active.has('top-level-await')) {
        const r = fixTopLevelAwait(cur)
        if (r.transforms.length) { ft.push(...r.transforms.map((t) => ({ ...t, file }))); cur = r.source }
      }
      if (ft.length) { transforms.push(...ft); filesToWrite[file] = cur }
    }
  }
  return { transforms, moves, files: filesToWrite, hasChanges: transforms.length > 0 || moves.length > 0 }
}

export function applyCodemodPlan(pluginDir, plan) {
  const relPaths = Object.keys(plan.files || {})
  if (!plan.hasChanges || !relPaths.length) return { ...NO_BACKUP, writtenFiles: [] }
  const backup = backupBeforeWrite(pluginDir, relPaths)
  for (const [rel, content] of Object.entries(plan.files)) {
    const abs = path.join(pluginDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return { ...backup, writtenFiles: relPaths }
}
