#!/usr/bin/env node
// fix-peer-deps.mjs —— 批量把宿主核心包从 dependencies 挪进 peerDependencies（默认 dry-run）。
import fs from 'node:fs'
import path from 'node:path'
import { planPeerFix, PEER_ONLY_PACKAGES } from './lib/peer-fix.mjs'
import { printJson } from './lib/scanner.mjs'
import { backupBeforeWrite } from './lib/backup.mjs'
import { readPackageJsonStrict } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

const CORE_PEER_SET = new Set(PEER_ONLY_PACKAGES)
const USAGE = '用法: node scripts/fix-peer-deps.mjs [目录...] [--installed] [--apply] [--json]'

function parseArgs(argv) {
  const out = { dirs: [], installed: false, apply: false, json: false, help: false }
  for (const a of argv) {
    if (a === '--installed') out.installed = true
    else if (a === '--apply') out.apply = true
    else if (a === '--json') out.json = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n${USAGE}\n`); process.exit(1) }
    else out.dirs.push(a)
  }
  return out
}

const isInstalledDshPluginPkg = (pkg) => {
  if (!pkg || typeof pkg !== 'object') return false
  const n = String(pkg.name || '')
  return !CORE_PEER_SET.has(n) && (pkg.dsh != null || /(?:^|\/)dsh-/.test(n) || /-dsh$/.test(n))
}

function listInstalledPluginDirs() {
  const root = process.env.DSH_PFA_PROFILES_ROOT || path.join(process.env.HOME || '', '.dsh', 'profiles'), out = []
  if (!fs.existsSync(root)) return out
  for (const profile of fs.readdirSync(root)) {
    const nm = path.join(root, profile, 'node_modules')
    if (!fs.existsSync(nm)) continue
    const walk = (dir, d) => {
      if (d > 2) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if ((!e.isDirectory() && !e.isSymbolicLink()) || e.name.startsWith('.')) continue
        const full = path.join(dir, e.name)
        if (e.name.startsWith('@')) { walk(full, d + 1); continue }
        if (!fs.existsSync(path.join(full, 'package.json'))) continue
        try { if (!isInstalledDshPluginPkg(readPackageJsonStrict(full))) continue } catch {}
        out.push({ dir: full, profile, name: e.name })
      }
    }
    walk(nm, 0)
  }
  return out
}

export function runFixPeerDeps(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) { process.stderr.write(`${USAGE}\n`); return 0 }
  let targets = args.dirs.map((d) => ({ dir: path.resolve(d), name: path.basename(path.resolve(d)) }))
  if (args.installed || !targets.length) targets = targets.concat(listInstalledPluginDirs())
  const seen = new Set()
  targets = targets.filter((t) => { const k = fs.existsSync(t.dir) ? fs.realpathSync(t.dir) : t.dir; return seen.has(k) ? false : (seen.add(k), true) })

  const results = []
  for (const t of targets) {
    try {
      const plan = planPeerFix(readPackageJsonStrict(t.dir))
      if (plan.moves.length) results.push({ dir: t.dir, name: t.name, moves: plan.moves, files: plan.files, description: plan.description })
    } catch (err) { results.push({ dir: t.dir, name: t.name, error: `package.json 读不出来：${err.message}` }) }
  }
  const fixable = results.filter((r) => r.moves?.length), unreadable = results.filter((r) => r.error), applied = []
  if (args.apply) {
    for (const r of fixable) {
      try {
        const backup = backupBeforeWrite(r.dir, ['package.json'])
        for (const [rel, content] of Object.entries(r.files)) fs.writeFileSync(path.join(r.dir, rel), content)
        applied.push({ dir: r.dir, name: r.name, moves: r.moves.length, ...backup })
      } catch (err) { applied.push({ dir: r.dir, name: r.name, error: err.message }) }
    }
  }
  if (args.json) {
    printJson({ mode: args.apply ? 'applied' : 'dry-run', scanned: targets.length, fixable: fixable.length, unreadable: unreadable.length, results: results.map(({ dir, name, error, moves }) => ({ dir, name, error, moves })), applied })
  } else {
    process.stderr.write(`包面修补${args.apply ? '（已落盘）' : '（dry-run）'}：扫描 ${targets.length} 个，待修补 ${fixable.length} 个\n`)
    for (const r of fixable) { process.stderr.write(`  ${r.name}\n`); for (const m of r.moves) process.stderr.write(`      ${m.from} → ${m.to}\n`) }
  }
  return fixable.length ? 2 : 0
}

if (isMainEntry(import.meta.url)) process.exit(runFixPeerDeps())
