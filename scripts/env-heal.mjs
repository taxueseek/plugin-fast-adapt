#!/usr/bin/env node
// env-heal.mjs —— 覆盖层旧包自愈（默认 dry-run，--apply 移入回收站）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { parseCliFlags } from './lib/usage.mjs'

const trashDir = () => path.join(os.homedir(), '.dsh', '.trash', new Date().toISOString().slice(0, 10))

export function healOverlays({ dryRun = true, includeHigh = false } = {}) {
  const findings = probeEnvironment(process.cwd(), { skipTsconfig: true, skipActivation: true, skipProcesses: true }).overlayFindings
  const criticalCount = findings.filter((f) => f.severity === 'critical').length
  const highCount = findings.filter((f) => f.severity === 'high').length
  const targets = findings.filter((f) => f.severity === 'critical' || (includeHigh && f.severity === 'high'))
  const skippedHighCount = includeHigh ? 0 : highCount
  const actions = targets.map((f) => ({
    from: f.path, to: path.join(trashDir(), f.profile, path.basename(f.path)), package: f.package, version: f.version, severity: f.severity, dryRun,
  }))
  if (!dryRun) {
    for (const a of actions) { fs.mkdirSync(path.dirname(a.to), { recursive: true }); fs.renameSync(a.from, a.to) }
  }
  const nextStep = actions.length
    ? (dryRun ? '以上为 dry-run 预览；加 --apply 移入 ~/.dsh/.trash/ 并重启 DSH 宿主生效。' : '覆盖层已清理。必须完全退出并重启 DSH 宿主，只换文件不重载时内存里的旧投影仍在。')
    : skippedHighCount > 0
      ? `没有 critical 覆盖层包，但发现 ${skippedHighCount} 个 high 跨 minor 脱节包；加 --include-high 可纳入自愈。`
      : '没有需要处理的 critical 覆盖层包。'
  return {
    mode: dryRun ? 'dry-run' : 'healed', findings: findings.length, criticalCount, highCount, skippedHighCount, moved: actions.length, actions, nextStep,
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/env-heal.mjs [--apply] [--include-high]'
  const { flags, help } = parseCliFlags(process.argv.slice(2), { booleans: ['apply', 'include-high'], usage: USAGE, exitCode: 2 })
  if (help) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const apply = Boolean(flags.apply), includeHigh = Boolean(flags['include-high']), r = healOverlays({ dryRun: !apply, includeHigh })
  printJson(r)
  process.stderr.write(`\n模式: ${r.mode} | 覆盖层: ${r.findings}（critical ${r.criticalCount} / high ${r.highCount}）| 已处理: ${r.moved}\n${r.nextStep}\n`)
}
