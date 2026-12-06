#!/usr/bin/env node
// codemod.mjs —— 确定性代码与包面自动修补 CLI 入口（默认 dry-run，--apply 落盘并备份）。
import fs from 'node:fs'
import path from 'node:path'
import { CODEMOD_RULES, planCodemods, applyCodemodPlan } from './lib/codemod.mjs'
import { readPluginSources, readLoadedModuleGraph } from './standards-scan.mjs'
import { printJson } from './lib/scanner.mjs'
import { readPackageJsonStrict } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

const USAGE = '用法: node scripts/codemod.mjs <插件目录> [--apply] [--json] [--rule <id>] | --rules'

function parseArgs(argv) {
  const out = { dir: null, apply: false, json: false, rules: false, focusRule: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--apply') out.apply = true
    else if (a === '--json') out.json = true
    else if (a === '--rules') out.rules = true
    else if (a === '--rule') out.focusRule = argv[++i] || null
    else if (a === '--help' || a === '-h') out.help = true
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n${USAGE}\n`); process.exit(2) }
    else if (!out.dir) out.dir = a
  }
  return out
}

export function runCodemodCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) { process.stderr.write(`${USAGE}\n`); return 0 }
  if (args.rules) {
    if (args.json) printJson(CODEMOD_RULES)
    else for (const r of CODEMOD_RULES) process.stdout.write(`• ${r.id} (${r.safety}/${r.severity}) — ${r.title}\n`)
    return 0
  }
  if (!args.dir) { process.stderr.write(`请指定插件目录。\n${USAGE}\n`); return 2 }
  const targetDir = path.resolve(args.dir)
  if (!fs.existsSync(targetDir)) { process.stderr.write(`插件目录不存在: ${targetDir}\n`); return 2 }
  let pkg = null
  if (fs.existsSync(path.join(targetDir, 'package.json'))) {
    try { pkg = readPackageJsonStrict(targetDir) } catch (e) { process.stderr.write(`package.json 无法解析: ${e.message}\n`); return 2 }
  }
  const graphFiles = pkg ? readLoadedModuleGraph(targetDir, pkg).files : []
  const files = graphFiles.length ? graphFiles : readPluginSources(targetDir)
  const plan = planCodemods(targetDir, { files, pkg, rules: args.focusRule ? [args.focusRule] : null })
  if (args.json) {
    const res = { plan, ...(args.apply && plan.hasChanges ? { applied: applyCodemodPlan(targetDir, plan) } : {}) }
    printJson(res)
    return 0
  }
  if (!plan.hasChanges) { process.stdout.write(`${path.basename(targetDir)}: 无需修补。\n`); return 0 }
  for (const m of plan.moves || []) process.stdout.write(`  [peer] ${m.from} → ${m.to}\n`)
  for (const t of plan.transforms || []) process.stdout.write(`  [${t.rule}] ${t.file}:${t.line} ${t.description}\n`)
  if (args.apply) {
    const res = applyCodemodPlan(targetDir, plan)
    process.stdout.write(`修补已落盘，已备份 ${res.backupFiles.length} 个文件至 ${res.backupDir}\n`)
    return 0
  }
  process.stdout.write(`dry-run 预览模式，确认落盘请加 --apply。\n`)
  return 1
}

if (isMainEntry(import.meta.url)) process.exit(runCodemodCli())
