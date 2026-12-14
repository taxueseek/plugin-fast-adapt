// lib/plugin-snapshot.mjs —— 插件源码单遍快照：一次遍历、一次读盘、惰性词法缓存。
// 在 code-scan / plugin-audit / standards / codemod 之间复用，消除重复 I/O 与扫描根漂移。
import fs from 'node:fs'
import path from 'node:path'
import { scanSource } from './scanner.mjs'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.trash', 'coverage'])
const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])

export function findSourceFiles(root, { maxDepth = 6 } = {}) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full, depth + 1)
      else if (SOURCE_EXT.has(path.extname(e.name))) out.push(full)
    }
  }
  walk(root, 0)
  return out
}

export function pickScanRoots(pluginDir) {
  const existing = (dirs) => dirs.map((d) => path.join(pluginDir, d)).filter((f) => fs.existsSync(f))
  if (fs.existsSync(path.join(pluginDir, 'src'))) return existing(['src', 'client', 'web', 'ui'])
  const merged = [...existing(['lib', 'dist']), ...existing(['client', 'web', 'ui'])]
  return merged.length ? merged : [pluginDir]
}

export function isCompiledBundle(rel, source) {
  if (source.length <= 128 * 1024) return false
  if (/(?:^|\/)(?:lib|dist)\//.test(rel.split(path.sep).join('/'))) return true
  let lines = 1
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) lines++
  return source.length / lines > 300
}

export function extractImportsFast(source) {
  const imports = [], re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"\n]{1,200})['"]/g
  let m
  while ((m = re.exec(source)) !== null) imports.push({ source: m[1], kind: 'value' })
  return imports
}

export function createPluginSnapshot(pluginDir) {
  const root = path.resolve(pluginDir)
  const roots = pickScanRoots(root)
  const absFiles = roots.flatMap((r) => findSourceFiles(r))
  const entries = absFiles.map((file) => {
    const rel = path.relative(root, file)
    const normRel = rel.split(path.sep).join('/')
    const source = fs.readFileSync(file, 'utf8')
    const bundled = isCompiledBundle(rel, source)
    let fullScanned = null, fastScanned = null, lines = null
    return {
      file, rel, normRel, source, bundled,
      get lines() { return lines || (lines = source.split('\n')) },
      scanFull() { return fullScanned || (fullScanned = scanSource(source)) },
      scanAudit() {
        if (!bundled) return this.scanFull()
        return fastScanned || (fastScanned = { imports: extractImportsFast(source), calls: [], memberAccess: [], strings: [] })
      },
    }
  })
  return { root, roots, scanRoots: roots.map((r) => path.relative(root, r) || '.'), entries }
}
