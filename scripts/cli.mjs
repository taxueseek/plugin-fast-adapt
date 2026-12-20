#!/usr/bin/env node
// cli.mjs —— npm bin 入口（npx plugin-fast-adapt doctor|fleet|check|audit|seams|gate|fix|heal|logs|new|types），进程内直调消除二次冷启动。
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMainEntry } from './lib/main-entry.mjs'
import { readPackageJson } from './lib/package-json.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const SUBCOMMANDS = Object.freeze({
  doctor: 'env-doctor.mjs',
  fleet: 'fleet-sweep.mjs',
  check: 'run.mjs',
  audit: 'plugin-audit.mjs',
  seams: 'seams.mjs',
  gate: 'write-gate.mjs',
  fix: 'codemod.mjs',
  heal: 'env-heal.mjs',
  logs: 'run-log.mjs',
  new: 'scaffold.mjs',
  types: 'types-diff.mjs',
})

export function resolveCliCommand(args) {
  if (!Array.isArray(args) || !args.length) return { action: 'help' }
  const [first, ...rest] = args
  if (first === '--help' || first === '-h' || first === 'help') return { action: 'help' }
  if (first === '--version' || first === '-v') return { action: 'version' }
  if (Object.hasOwn(SUBCOMMANDS, first)) return { action: 'run', script: SUBCOMMANDS[first], args: rest }
  return { action: 'run', script: 'run.mjs', args }
}

export function formatHelp(version) {
  return `plugin-fast-adapt v${version}\n\n用法：\n  plugin-fast-adapt doctor [选项]              整机环境体检\n  plugin-fast-adapt fleet [选项]               全域集群插件巡检看板\n  plugin-fast-adapt check <插件目录> [选项]    单插件全链路编排（支持 --fix [--apply]）\n  plugin-fast-adapt audit <插件目录> [选项]    五维架构与常设规则体检\n  plugin-fast-adapt seams <符号或包名> [选项]  指南 × 接缝表 × 宿主索引三源查询\n  plugin-fast-adapt gate <插件目录> [选项]     六门出生证体检（entry/manifest/naming/secrets/smoke/critical）\n  plugin-fast-adapt fix <插件目录> [选项]      确定性代码与包面修补（默认 dry-run）\n  plugin-fast-adapt heal [--apply]             覆盖层旧包自愈（默认 dry-run）\n  plugin-fast-adapt logs [doctor|list|show]    运行日志 × 宿主日志交叉核对与脱敏\n  plugin-fast-adapt new <ns>/<name> [选项]     五形态插件脚手架\n  plugin-fast-adapt types [选项]               宿主类型签名差分与虚拟指南合成\n  plugin-fast-adapt <插件目录> [选项]          check 兼容简写\n\n选项：\n  -h, --help      显示帮助\n  -v, --version   显示版本号`
}

if (isMainEntry(import.meta.url)) {
  const pkg = readPackageJson(path.join(here, '..'))
  const resolved = resolveCliCommand(process.argv.slice(2))
  if (resolved.action === 'help') { console.log(formatHelp(pkg.version)); process.exit(0) }
  if (resolved.action === 'version') { console.log(`plugin-fast-adapt v${pkg.version}`); process.exit(0) }
  const targetScript = path.join(here, resolved.script)
  process.argv = [process.execPath, targetScript, ...resolved.args]
  await import(pathToFileURL(targetScript).href)
}
