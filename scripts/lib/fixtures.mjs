// lib/fixtures.mjs —— 事故夹具全量回归。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanStandards } from './standards.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { scanPlugin } from '../code-scan.mjs'
import { gitChildEnv, removeDirSafely } from './proc-env.mjs'
import { probePackageJson, readPackageJson } from './package-json.mjs'
import { phasesOf, summaryOf } from './run-states.mjs'
import { resolvePackageSubpathOnHost } from './host-scope.mjs'
import { checkPluginManifest, checkNamingProjection, scanHardcodedSecrets } from './gate-rules.mjs'

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures')
const EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const SKIP = new Set(['node_modules', '.git', 'dist', '.trash', 'coverage'])

export const listFixtures = (dir = FIXTURES_DIR) =>
  fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort() : []
export const loadExpected = (id, dir = FIXTURES_DIR) => JSON.parse(fs.readFileSync(path.join(dir, id, 'expected.json'), 'utf8'))
const inputDir = (id, dir = FIXTURES_DIR) => path.join(dir, id, 'input')

function evaluateAssert(expr, scope) {
  const names = Object.keys(scope)
  return new Function(...names, `"use strict"; return (${expr});`)(...names.map((n) => scope[n]))
}

function readInputSources(root) {
  const out = []
  const walk = (dir) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (EXTS.has(path.extname(e.name))) out.push({ file: path.relative(root, full).split(path.sep).join('/'), source: fs.readFileSync(full, 'utf8') })
    }
  }
  walk(root)
  return out
}

function runPipeline(dir, check = {}) {
  const cacheDir = fs.mkdtempSync(path.join(path.dirname(FIXTURES_DIR), 'pfa-fixture-cache-'))
  const args = [path.join(path.dirname(FIXTURES_DIR), 'scripts', 'run.mjs'), dir, '--offline', '--no-smoke', '--no-log', '--force']
  if (check.target) args.push('--target', check.target)
  try {
    const out = execFileSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, DSH_PFA_CACHE_DIR: cacheDir }, stdio: ['ignore', 'pipe', 'pipe'] })
    return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
  } finally { removeDirSafely(cacheDir) }
}

const CHECKERS = {
  standards(id, check) {
    const dir = inputDir(id), r = scanStandards(dir, { files: readInputSources(dir) })
    const hits = (rule) => r.findings.filter((f) => f.rule === rule).length
    return { pass: evaluateAssert(check.assert, { findings: r.findings, hits }), detail: { findingCount: r.findings.length, findings: r.findings.map((f) => ({ rule: f.rule, file: f.file, line: f.line })) } }
  },
  audit(id, check) {
    const report = auditPlugin(inputDir(id), { hostInfo: null, hostLibText: null })
    return { pass: evaluateAssert(check.assert, { report, findings: report.findings, scores: report.scores }), detail: { overallScore: report.overallScore, priorityCounts: report.priorityCounts, findings: report.findings.map((f) => ({ priority: f.priority, severity: f.severity, file: f.file, title: f.title, rule: f.rule })) } }
  },
  scan(id, check) {
    const guides = [{ version: 'v0.2.2-test', topic: 'fixture', guideFile: 'fixture/guide.md', titleLine: 1, title: 'fixture guide', description: '', change: 'Change', migration: 'Migration', anchors: { packages: check.anchors?.packages || [], members: [], codes: check.anchors?.codes || [], introduced: [] }, virtual: false }]
    const r = scanPlugin(inputDir(id), guides, { localVersion: '0.2.1', targetVersion: '0.2.2', verifyHost: false })
    return { pass: evaluateAssert(check.assert, { findings: r.findings }), detail: { findingCount: r.findingCount, findings: r.findings.map((f) => ({ kind: f.kind, symbol: f.symbol, line: f.line })) } }
  },
  env(id, check) {
    const scope = { gitChildEnv, removeDirSafely, env: check.env || {} }
    if (/removeDirSafely\(link\)/.test(check.assert)) {
      const base = fs.mkdtempSync(path.join(path.dirname(FIXTURES_DIR), 'pfa-fixture-'))
      try {
        const target = path.join(base, 'target'), link = path.join(base, 'link')
        fs.mkdirSync(target, { recursive: true })
        fs.writeFileSync(path.join(target, 'keep.txt'), 'keep')
        try { fs.symlinkSync(target, link, 'dir') } catch { return { pass: true, skipped: '本机不允许建符号链接', detail: null } }
        scope.link = link
        scope.targetKept = () => fs.existsSync(path.join(target, 'keep.txt'))
        return { pass: evaluateAssert(check.assert, scope), detail: { linkKind: 'symlink', targetStillThere: scope.targetKept() } }
      } finally { removeDirSafely(base) }
    }
    return { pass: evaluateAssert(check.assert, scope), detail: { env: check.env || {} } }
  },
  pkg(id, check) {
    const dir = inputDir(id), probe = probePackageJson(dir), pkg = readPackageJson(dir)
    return { pass: evaluateAssert(check.assert, { probePackageJson, readPackageJson, dir, probe, pkg }), detail: { probe: { status: probe.status, bom: probe.bom }, version: pkg?.version ?? null } }
  },
  typecheck(id, check) {
    const report = runPipeline(inputDir(id), check)
    return { pass: evaluateAssert(check.assert, { report, typecheck: report.typecheck }), detail: { typecheck: report.typecheck } }
  },
  runlog(id, check) {
    const record = JSON.parse(fs.readFileSync(path.join(inputDir(id), 'run-record.json'), 'utf8'))
    const projected = { phases: phasesOf(record), ...summaryOf(record) }
    return { pass: evaluateAssert(check.assert, { projected, phasesOf }), detail: projected }
  },
  subpath(id, check) {
    const result = resolvePackageSubpathOnHost(check.specifier, { location: path.join(inputDir(id), 'host', 'node_modules', '@deepseek-ai', 'dsh') })
    return { pass: evaluateAssert(check.assert, { result }), detail: result }
  },
  gate(id, check) {
    const dir = inputDir(id)
    const manifest = checkPluginManifest(dir)
    const naming = checkNamingProjection(dir, readPackageJson(dir))
    const secrets = scanHardcodedSecrets(dir)
    return { pass: evaluateAssert(check.assert, { manifest, naming, secrets }), detail: { manifest, naming, secrets: { hits: secrets.hits, filesScanned: secrets.filesScanned } } }
  },
}

export function runFixtures({ dir = FIXTURES_DIR, ids = null } = {}) {
  const all = ids ?? listFixtures(dir), passed = [], failed = [], skipped = []
  for (const id of all) {
    let expected
    try { expected = loadExpected(id, dir) } catch (err) { failed.push({ id, error: `expected.json 读不出来：${err.message}`, detail: null }); continue }
    const checker = CHECKERS[expected.check?.kind]
    if (!checker) { failed.push({ id, error: `未知 check.kind：${expected.check?.kind}`, detail: Object.keys(CHECKERS) }); continue }
    try {
      const r = checker(id, expected.check)
      if (r.skipped) skipped.push({ id, reason: r.skipped })
      else if (r.pass) passed.push(id)
      else failed.push({ id, error: `断言未过：${expected.check.assert}`, detail: r.detail })
    } catch (err) { failed.push({ id, error: err.message, detail: null }) }
  }
  return { total: all.length, passed, failed, skipped }
}
