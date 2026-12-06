#!/usr/bin/env node
// standards-scan.mjs —— 上游常设规则（9 条机械可判项）单兵扫描入口。
import fs from 'node:fs'
import path from 'node:path'
import { scanStandards, standardsScore, STANDARDS_RULES } from './lib/standards.mjs'
import { findSourceFiles, pickScanRoots } from './code-scan.mjs'
import { printJson } from './lib/scanner.mjs'
import { probePackageJson } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

function parseArgs(argv) {
  const out = { dir: null, json: false, compact: false, rules: false, focusRule: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') out.json = true
    else if (a === '--compact') out.compact = true
    else if (a === '--rules') out.rules = true
    else if (a === '--rule') out.focusRule = argv[++i] || null
    else if (a === '--help' || a === '-h') { process.stderr.write('用法: node scripts/standards-scan.mjs <插件目录> [--json] [--compact] [--rule <id>] | --rules\n'); process.exit(0) }
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n用法: node scripts/standards-scan.mjs <插件目录> [--json] [--compact] [--rule <id>] | --rules\n`); process.exit(1) }
    else if (!out.dir) out.dir = a
  }
  return out
}

export function readPluginSources(dir, { extraRoots = null } = {}) {
  return (extraRoots || pickScanRoots(dir)).flatMap((r) => findSourceFiles(r)).map((abs) => ({
    file: path.relative(dir, abs).split(path.sep).join('/'),
    source: fs.readFileSync(abs, 'utf8'),
  }))
}

export function readLoadedModuleGraph(dir, pkg) {
  const srcRoots = ['src', 'client', 'web', 'ui'].map((d) => path.join(dir, d)).filter((f) => fs.existsSync(f))
  if (srcRoots.length) {
    const files = readPluginSources(dir, { extraRoots: srcRoots })
    const mainBase = typeof pkg?.main === 'string' ? path.basename(pkg.main.replace(/^\.\//, '')).replace(/\.(?:js|mjs|cjs)$/, '') : 'index'
    const entry = files.find((f) => f.file.startsWith('src/') && (f.file.endsWith(`/${mainBase}.ts`) || f.file.endsWith(`/${mainBase}.tsx`) || f.file === `src/${mainBase}.ts` || f.file === `src/${mainBase}.tsx`))?.file
      || files.find((f) => f.file === 'src/index.ts' || f.file === 'src/index.tsx')?.file
      || files.find((f) => f.file.endsWith(`/${mainBase}.ts`) || f.file.endsWith(`/${mainBase}.tsx`) || f.file === `${mainBase}.ts` || f.file === `${mainBase}.tsx`)?.file
      || files.find((f) => /(?:^|\/)index\.(?:ts|tsx)$/.test(f.file))?.file || files[0]?.file || null
    return { files, entries: entry ? [entry] : [] }
  }
  const entryPaths = []
  const addEntry = (p) => {
    if (typeof p !== 'string' || !p.startsWith('./')) return
    const rel = p.slice(2)
    if (rel && !/\.d\.[cm]?ts$/.test(rel) && !entryPaths.includes(rel)) entryPaths.push(rel)
  }
  addEntry(pkg?.main); addEntry(pkg?.module)
  const walkExp = (n) => { if (typeof n === 'string') addEntry(n); else if (n && typeof n === 'object') Object.values(n).forEach(walkExp) }
  walkExp(pkg?.exports)
  for (const c of ['lib/index.js', 'src/index.ts', 'index.js']) if (fs.existsSync(path.join(dir, c))) addEntry(`./${c}`)
  if (!entryPaths.length) return { files: [], entries: [] }

  const seen = new Set(), out = [], queue = [...entryPaths]
  while (queue.length) {
    const rel = queue.shift()
    if (!rel || seen.has(rel)) continue
    seen.add(rel)
    const abs = path.resolve(dir, rel), inside = path.relative(dir, abs)
    if (inside.startsWith('..') || path.isAbsolute(inside) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue
    const source = fs.readFileSync(abs, 'utf8')
    out.push({ file: inside.split(path.sep).join('/'), source })
    for (const m of source.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1] || m[2]
      if (!spec?.startsWith('.')) continue
      const base = path.dirname(rel)
      for (const c of [path.join(base, spec), `${path.join(base, spec)}.js`, path.join(base, spec, 'index.js')]) {
        const p = path.resolve(dir, c)
        if (fs.existsSync(p) && fs.statSync(p).isFile()) { queue.push(c.split(path.sep).join('/')); break }
      }
    }
  }
  return { files: out, entries: entryPaths }
}

export function runStandardsScan(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.rules) {
    const payload = { rules: STANDARDS_RULES.map(({ id, title, priority, severity, upstream, note }) => ({ id, title, priority, severity, upstream, note })), count: STANDARDS_RULES.length, source: 'docs/defensive-patterns/', note: '规则表只有一份（scripts/lib/standards.mjs）。' }
    if (args.json) printJson(payload)
    else {
      process.stderr.write(`常设规则检出表（${payload.count} 条，出处 ${payload.source}）\n\n`)
      for (const r of payload.rules) process.stderr.write(`  [${r.priority}] ${r.id} — ${r.title}\n        ${r.upstream}\n        ${r.note}\n\n`)
    }
    return 0
  }
  const dir = path.resolve(args.dir || process.cwd())
  if (!fs.existsSync(path.join(dir, 'package.json'))) { process.stderr.write(`找不到 package.json: ${path.join(dir, 'package.json')}\n`); return 1 }
  const probe = probePackageJson(dir)
  if (probe.status === 'corrupt') { process.stderr.write(`package.json 解析失败${probe.bom ? '（文件带 UTF-8 BOM）' : ''}：${probe.error}\n`); return 2 }
  const graph = readLoadedModuleGraph(dir, probe.pkg)
  const sources = graph.files.length ? graph.files : readPluginSources(dir)
  const result = scanStandards(dir, { files: sources, entryFile: graph.files.length ? graph.entries[0] : null })
  const findings = args.focusRule ? result.findings.filter((f) => f.rule === args.focusRule) : result.findings
  const score = standardsScore(findings), blockers = findings.filter((f) => f.priority === 'P0' || f.priority === 'P1')
  if (args.compact || args.json) {
    printJson({ plugin: path.basename(dir), root: dir, entry: result.entry, exportNames: result.exportNames, standardsScore: score, findingCount: findings.length, ruleCount: STANDARDS_RULES.length, blockers: blockers.map(({ priority, rule, file, line, title, evidence }) => ({ priority, rule, file, line, title, evidence })), findings })
  } else {
    printJson({ plugin: path.basename(dir), standardsScore: score, findingCount: findings.length, findings })
    process.stderr.write(`\n插件: ${path.basename(dir)}（扫 ${result.scannedFiles} 个文件）| 常设规则分: ${score}/100 | 命中 ${findings.length} 处\n`)
  }
  return blockers.length ? 2 : 0
}

if (isMainEntry(import.meta.url)) process.exit(runStandardsScan())
