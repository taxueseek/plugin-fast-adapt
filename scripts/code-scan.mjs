#!/usr/bin/env node
// code-scan.mjs —— 扫描插件代码并匹配官方 upgrade-guide 与 types-diff 虚拟指南锚点。
import fs from 'node:fs'
import path from 'node:path'
import { printJson, scanSource, compareVersions, packageBase } from './lib/scanner.mjs'
import { loadGuides, listGuideVersions } from './lib/guide-parser.mjs'
import { loadSynthesizedGuides } from './lib/types-diff.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { packageOnHost } from './lib/host-scope.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.trash', 'coverage'])
const SOURCE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const SEVERITY_BY_KIND = { package: 'critical', member: 'high', code: 'medium' }
const KIND_ORDER = { package: 0, member: 1, code: 2 }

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

function prepareAnchor(anchor) {
  const parts = anchor.split('.'), last = parts[parts.length - 1]
  return { anchor, last, obj: parts.slice(0, -1).join('.'), multi: parts.length >= 2, short: last.length < 6 }
}

function preparedAnchorMatches(prep, dotted) {
  if (dotted === prep.anchor) return true
  if (!prep.multi || prep.short) return false
  const dot = dotted.lastIndexOf('.')
  if (dot === -1 || dotted.slice(dot + 1) !== prep.last) return false
  const dObj = dotted.slice(0, dot)
  return dObj === prep.obj || dObj.endsWith(`.${prep.obj}`) || prep.obj.endsWith(`.${dObj}`)
}

export const anchorMatches = (anchor, dotted) => preparedAnchorMatches(prepareAnchor(anchor), dotted)

function isIntroduced(introduced, anchor) {
  if (!introduced.size) return false
  if (introduced.has(anchor)) return true
  const last = anchor.split('.').pop()
  for (const sym of introduced) if (sym === last || sym.endsWith(`.${last}`)) return true
  return false
}

export function pickMigrationSteps(guide, symbol) {
  if (!guide.migration) return []
  const needle = symbol.toLowerCase()
  return guide.migration.split(/\n\s*\d+\.\s+/).map((s) => s.trim()).filter(Boolean)
    .map((step, i) => {
      const low = step.toLowerCase()
      let score = low.includes(needle) ? 2 : 0
      for (const pkg of guide.anchors.packages) if (low.includes(pkg.toLowerCase())) score++
      return { step, index: i + 1, score }
    })
    .filter((s) => s.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)
    .map((s) => `步骤 ${s.index}: ${s.step.replace(/\s+/g, ' ').slice(0, 400)}`)
}

export function verifyPackagesAgainstHost(findings, hostInfo = null) {
  let checked = 0, downgraded = 0
  const verified = findings.map((f) => {
    if (f.kind !== 'package') return f
    const pkg = packageBase(f.symbol)
    checked++
    const { status, checkedWhere } = packageOnHost(pkg, hostInfo)
    if (status === 'present') {
      downgraded++
      return { ...f, severity: 'info', verified: status, checkedWhere, verificationNote: `实测：${pkg} 仍存在于目标宿主安装目录，guide 只是提及并非移除，「装载必炸」不成立。请核对 guide 原文确认真正的变更主体（如配置取值、某方法的行为）。` }
    }
    return { ...f, verified: status, ...(checkedWhere ? { checkedWhere } : {}), ...(status === 'absent' ? { verificationNote: `实测：${pkg} 在目标宿主安装目录不存在，与 guide 声称一致。` } : {}) }
  })
  return { findings: verified, checked, downgraded }
}

export function scanPlugin(pluginDir, guides, { localVersion = null, targetVersion = null, hostInfo = undefined, verifyHost = true } = {}) {
  const roots = pickScanRoots(pluginDir)
  const files = roots.flatMap((r) => findSourceFiles(r))
  const relevant = guides.filter((g) => !localVersion || !targetVersion || (compareVersions(g.version, localVersion) > 0 && compareVersions(g.version, targetVersion) <= 0))
  const realCovered = { packages: new Set(), members: new Set(), codes: new Set() }
  for (const g of relevant) {
    if (g.virtual) continue
    for (const k of ['packages', 'members', 'codes']) for (const v of g.anchors[k] || []) realCovered[k].add(v)
  }

  const guideIndex = relevant.map((guide) => {
    const intro = new Set(guide.anchors.introduced || [])
    const keep = (k) => (guide.anchors[k] || []).filter((x) => !isIntroduced(intro, x) && (!guide.virtual || !realCovered[k].has(x)))
    const memberBuckets = new Map()
    for (const a of keep('members')) {
      const p = prepareAnchor(a)
      if (!memberBuckets.has(p.last)) memberBuckets.set(p.last, [])
      memberBuckets.get(p.last).push(p)
    }
    const codeMatchers = keep('codes').map((code) => ({ code, re: new RegExp(`(?:^|[^A-Za-z0-9_-])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Za-z0-9_-])`) }))
    return { guide, packages: keep('packages'), memberBuckets, codeMatchers }
  })

  const findings = []
  let scannedFiles = 0, scannedLines = 0
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8'), sourceLines = source.split('\n')
    scannedFiles++; scannedLines += sourceLines.length
    const evidenceOf = (line) => { const t = sourceLines[line - 1]?.trim(); return !t ? null : t.length > 160 ? `${t.slice(0, 157)}…` : t }
    const scanned = scanSource(source), relFile = path.relative(pluginDir, file)
    const memberHits = [
      ...scanned.memberAccess.map((m) => ({ name: m.member, dotted: `${m.object}.${m.member}`, line: m.line })),
      ...scanned.calls.map((c) => ({ name: c.name, dotted: c.name, line: c.line })),
    ]
    const pushHit = (guide, kind, line, symbol, migKey) => findings.push({
      file: relFile, line, symbol, kind, severity: SEVERITY_BY_KIND[kind], evidence: evidenceOf(line),
      guide: `${guide.version}/${guide.topic}`, guideFile: guide.guideFile ?? null, guideLine: guide.titleLine ?? null,
      title: guide.title, migration: pickMigrationSteps(guide, migKey), source: guide.source || 'official-guide',
    })

    for (const { guide, packages, memberBuckets, codeMatchers } of guideIndex) {
      for (const imp of scanned.imports) for (const pkg of packages) if (imp.source === pkg || imp.source.startsWith(`${pkg}/`)) pushHit(guide, 'package', imp.line, imp.source, pkg)
      for (const hit of memberHits) for (const prep of memberBuckets.get(hit.name) || []) if (preparedAnchorMatches(prep, hit.dotted)) pushHit(guide, 'member', hit.line, hit.dotted, hit.name)
      for (const { code, re } of codeMatchers) for (const str of scanned.strings) if (str.value === code || re.test(str.value)) pushHit(guide, 'code', str.line, code, code)
    }
  }

  const seen = new Set()
  const unique = findings.filter((f) => { const k = `${f.file}:${f.line}:${f.symbol}:${f.guide}`; return seen.has(k) ? false : (seen.add(k), true) })
  const resolvedHost = hostInfo === undefined ? findGlobalDsh() : hostInfo
  const hv = verifyHost ? verifyPackagesAgainstHost(unique, resolvedHost) : { findings: unique, checked: 0, downgraded: 0 }
  const byGuide = new Map()
  for (const f of hv.findings) { if (!byGuide.has(f.guide)) byGuide.set(f.guide, []); byGuide.get(f.guide).push(f) }
  const docGap = hv.findings.filter((f) => f.source === 'types-diff')

  return {
    pluginDir: path.resolve(pluginDir),
    scanRoots: roots.map((r) => path.relative(pluginDir, r) || '.'),
    scannedFiles, scannedLines,
    guideVersionsAvailable: [...new Set(guides.map((g) => g.version))].sort(compareVersions),
    guidesConsidered: relevant.length,
    window: { localVersion, targetVersion },
    hostVerification: { host: resolvedHost ? { version: resolvedHost.version, source: resolvedHost.source } : null, packagesChecked: hv.checked, downgradedToInfo: hv.downgraded },
    docGapCount: docGap.length,
    docGapSymbols: [...new Set(docGap.map((f) => f.symbol))].sort(),
    findingCount: hv.findings.length,
    bySeverity: Object.entries(hv.findings.reduce((a, f) => ((a[f.severity] = (a[f.severity] || 0) + 1), a), {})),
    findingsByGuide: Object.fromEntries([...byGuide.entries()].sort()),
    findings: hv.findings.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.file.localeCompare(b.file) || a.line - b.line),
  }
}

export function scanPluginFromGuideRoot(pluginDir, guideRoot, options = {}) {
  const guides = listGuideVersions(guideRoot).flatMap((v) => loadGuides(guideRoot, v))
  if (options.synthesizedDir) guides.push(...loadSynthesizedGuides(options.localVersion, { maxVersion: options.targetVersion, rootDir: options.synthesizedDir }))
  return scanPlugin(pluginDir, guides, options)
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node code-scan.mjs <plugin-dir> <guide-root> [local-version] [target-version] [synthesized-dir]'
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const unknown = findUnknownFlag(argv, [])
  if (unknown) usageError(USAGE, `未知参数「${unknown}」`)
  const [pluginDir = process.cwd(), guideRoot, localVersion = null, targetVersion = null, synthesizedDir = null] = argv
  if (!guideRoot || !fs.existsSync(guideRoot)) usageError(USAGE, guideRoot ? `指南目录不存在: ${guideRoot}` : '缺 <guide-root>')
  const r = scanPluginFromGuideRoot(pluginDir, guideRoot, { localVersion, targetVersion, synthesizedDir })
  printJson(r)
  const sev = Object.fromEntries(r.bySeverity)
  process.stderr.write(`\n扫描 ${r.scannedFiles} 个文件 / ${r.scannedLines} 行\n命中: ${r.findingCount} 处（critical ${sev.critical || 0} / high ${sev.high || 0} / medium ${sev.medium || 0} / info ${sev.info || 0}），doc-gap ${r.docGapCount} 处\n`)
}
