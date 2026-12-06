#!/usr/bin/env node
// env-heal.mjs —— 覆盖层旧包自愈（默认 dry-run，--apply 移入回收站）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'

const trashDir = () => path.join(os.homedir(), '.dsh', '.trash', new Date().toISOString().slice(0, 10))

export function healOverlays({ dryRun = true } = {}) {
  const findings = probeEnvironment(process.cwd(), { skipTsconfig: true, skipActivation: true, skipProcesses: true }).overlayFindings
  const actions = findings.filter((f) => f.severity === 'critical').map((f) => ({
    from: f.path, to: path.join(trashDir(), f.profile, path.basename(f.path)), package: f.package, version: f.version, dryRun,
  }))
  if (!dryRun) {
    for (const a of actions) { fs.mkdirSync(path.dirname(a.to), { recursive: true }); fs.renameSync(a.from, a.to) }
  }
  return {
    mode: dryRun ? 'dry-run' : 'healed', findings: findings.length, criticalCount: actions.length, moved: actions.length, actions,
    nextStep: actions.length ? '覆盖层已清理。必须完全退出并重启 DSH 宿主，只换文件不重载时内存里的旧投影仍在。' : '没有需要处理的 critical 覆盖层包。',
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/env-heal.mjs [--apply]'
  const unknown = findUnknownFlag(process.argv.slice(2), ['--apply', '--help', '-h'])
  if (unknown) usageError(USAGE, `未知参数「${unknown}」`)
  if (process.argv.includes('--help') || process.argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const apply = process.argv.includes('--apply'), r = healOverlays({ dryRun: !apply })
  printJson(r)
  process.stderr.write(`\n模式: ${r.mode} | 覆盖层: ${r.findings}（critical ${r.criticalCount}）| 已处理: ${r.moved}\n${r.nextStep}\n`)
}
