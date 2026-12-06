#!/usr/bin/env node
// sync-skill.mjs —— 把本工具仓的技能面同步到下游技能目录并检查漂移。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { gitChildEnv } from './lib/proc-env.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { usageError } from './lib/usage.mjs'

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SURFACE = ['SKILL.md', 'README.md', 'README.zh-CN.md', 'README.ja.md', 'references', 'scripts', 'sub-skills']
const SKIP_DIRS = new Set(['node_modules', '.git', 'tmp', '.trash', 'coverage'])

export function skillSurface(root = TOOL_ROOT) {
  const out = []
  const walk = (rel) => {
    const full = path.join(root, rel)
    let st
    try { st = fs.statSync(full) } catch { return }
    if (st.isFile()) { out.push(rel); return }
    for (const e of fs.readdirSync(full, { withFileTypes: true })) {
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      const child = path.join(rel, e.name)
      if (e.isDirectory()) walk(child); else out.push(child.split(path.sep).join('/'))
    }
  }
  for (const item of SURFACE) walk(item)
  return out.sort()
}

const readMaybe = (f) => { try { return fs.readFileSync(f) } catch { return null } }

export function checkSkillSync({ srcRoot = TOOL_ROOT, destRoot } = {}) {
  if (!destRoot) throw new Error('需要 --dest <下游技能目录>')
  const dest = path.resolve(destRoot), missing = [], differing = []
  let same = 0
  for (const rel of skillSurface(srcRoot)) {
    const a = readMaybe(path.join(srcRoot, rel)), b = readMaybe(path.join(dest, rel))
    if (b === null) missing.push(rel)
    else if (a && a.equals(b)) same++
    else differing.push(rel)
  }
  return { srcRoot, destRoot: dest, missing, differing, same, clean: !missing.length && !differing.length }
}

export function syncSkill({ srcRoot = TOOL_ROOT, destRoot, dryRun = false } = {}) {
  if (!destRoot) throw new Error('需要 --dest <下游技能目录>')
  const dest = path.resolve(destRoot), written = []
  for (const rel of skillSurface(srcRoot)) {
    if (!dryRun) {
      const destFile = path.join(dest, rel)
      fs.mkdirSync(path.dirname(destFile), { recursive: true })
      fs.copyFileSync(path.join(srcRoot, rel), destFile)
    }
    written.push(rel)
  }
  return { srcRoot, destRoot: dest, written, dryRun }
}

export const realPathCanon = (p) => { try { return fs.realpathSync.native(p) } catch { return fs.realpathSync(p) } }

export function suggestCommitCommand({ srcRoot = TOOL_ROOT, destRoot } = {}) {
  try {
    const env = gitChildEnv().env
    const realDest = realPathCanon(destRoot)
    const repoRoot = realPathCanon(execFileSync('git', ['rev-parse', '--show-toplevel'], { env, cwd: destRoot, encoding: 'utf8' }).trim())
    const rel = path.relative(repoRoot, realDest).split(path.sep).join('/')
    const short = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { env, cwd: srcRoot, encoding: 'utf8' }).trim()
    return `git -C "${repoRoot}" add "${rel}" && git -C "${repoRoot}" commit -m "chore(fast-adapt): 同步独立仓 ${short}"`
  } catch { return null }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/sync-skill.mjs --dest <下游技能目录> [--check|--dry-run]'
  const argv = process.argv.slice(2), flags = { dest: null, check: false, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { process.stderr.write(`${USAGE}\n`); process.exit(0) }
    else if (a === '--dest') flags.dest = argv[++i]
    else if (a === '--check') flags.check = true
    else if (a === '--dry-run') flags.dryRun = true
    else usageError(USAGE, `未知参数「${a}」`)
  }
  if (!flags.dest) usageError(USAGE, '缺 --dest')
  if (flags.check) {
    const r = checkSkillSync({ destRoot: flags.dest })
    process.stderr.write(`\n漂移检查: 一致 ${r.same}｜缺失 ${r.missing.length}｜不同 ${r.differing.length} → ${r.clean ? '无漂移' : '有漂移'}\n`)
    process.exit(r.clean ? 0 : 1)
  }
  const r = syncSkill({ destRoot: flags.dest, dryRun: flags.dryRun })
  process.stderr.write(`\n${r.dryRun ? '[dry-run] 将写入' : '已写入'} ${r.written.length} 个文件 → ${r.destRoot}\n`)
  if (!flags.dryRun) { const s = suggestCommitCommand({ destRoot: r.destRoot }); if (s) process.stderr.write(`建议提交:\n  ${s}\n`) }
  process.exit(0)
}
