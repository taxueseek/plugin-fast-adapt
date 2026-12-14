#!/usr/bin/env node
// run.mjs —— 单插件全链路编排 CLI 外壳（编排逻辑在 lib/engine.mjs）。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { printJson } from './lib/scanner.mjs'
import { runPluginCheck } from './lib/engine.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { readPackageJson } from './lib/package-json.mjs'
import { parseCliFlags } from './lib/usage.mjs'

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const toolVersion = readPackageJson(TOOL_DIR)?.version ?? null
const VALUE_FLAGS = ['target', 'from', 'profile']
const BOOLEAN_FLAGS = ['offline', 'no-clone', 'no-smoke', 'no-typecheck', 'no-log', 'real-smoke', 'strict', 'force', 'check-upstream', 'compact', 'run-tests', 'fix', 'apply']
const USAGE = '用法: node scripts/run.mjs <插件目录> [<插件目录2> ...] [--target <版本>] [--from <版本>] [--profile <web|desktop>] [--no-clone] [--no-smoke] [--no-typecheck] [--no-log] [--real-smoke] [--run-tests] [--fix [--apply]] [--offline] [--strict] [--force] [--check-upstream] [--compact]'

const { flags: parsedFlags, positional, help: wantHelp } = parseCliFlags(process.argv.slice(2), { booleans: BOOLEAN_FLAGS, values: VALUE_FLAGS, usage: USAGE, exitCode: 1, formatUnknown: (a) => `未知参数: ${a}` })
const flag = (n) => parsedFlags[n] === true
const valueOf = (n) => (VALUE_FLAGS.includes(n) ? (parsedFlags[n] ?? null) : null)
if (wantHelp) { (flag('compact') ? process.stderr : process.stdout).write(`${USAGE}\n`); process.exit(0) }

const targetDirs = (positional.length ? positional : [process.cwd()]).map((d) => path.resolve(d))
for (const dir of targetDirs) {
  if (!fs.existsSync(path.join(dir, 'package.json'))) {
    process.stderr.write(`用法: node scripts/run.mjs <插件目录>（目录下要有 package.json，缺失: ${dir}）\n`)
    process.exit(1)
  }
}

const baseOptions = (shared = {}) => ({
  toolDir: TOOL_DIR, toolVersion,
  targetVersion: valueOf('target'), fromVersion: valueOf('from'), profile: valueOf('profile'),
  offline: flag('offline'), noClone: flag('no-clone'), noSmoke: flag('no-smoke'), noTypecheck: flag('no-typecheck'),
  noLog: flag('no-log'), realSmoke: flag('real-smoke'), runTests: flag('run-tests'), strict: flag('strict'),
  force: flag('force'), checkUpstream: flag('check-upstream'), fix: flag('fix'), apply: flag('apply'),
  compact: flag('compact'), shared,
})

if (targetDirs.length === 1) {
  const res = await runPluginCheck(targetDirs[0], baseOptions())
  printJson(res.output)
  if (!res.fastPass) {
    process.stderr.write(`\n${res.verdictLines.join('\n')}\n`)
    if (res.exitFail) process.stderr.write('\n下一步: 按报告中的 findings / tail 逐项修复后重跑本命令；装了没生效跑 run-log doctor，宿主起不来跑 log-doctor\n')
  }
  process.exit(res.exitFail ? 2 : 0)
} else {
  const batchStarted = Date.now()
  const shared = { baseEnv: probeEnvironment(null, { skipTsconfig: true, skipActivation: true }), guideCache: new Map(), curSig: null }
  const batchRes = await Promise.all(targetDirs.map((dir) => runPluginCheck(dir, { ...baseOptions(shared), batch: true })))
  const results = batchRes.map((r) => r.output)
  const failed = batchRes.filter((r) => r.exitFail).length
  for (const res of batchRes) process.stderr.write(`${res.exitFail ? '[FAIL]' : '[PASS]'} ${res.verdictLines[0]}\n`)
  const summary = { batch: true, count: results.length, passed: results.length - failed, failed, durationMs: Date.now() - batchStarted, results }
  printJson(summary)
  process.stderr.write(`\n[批处理完成] 共 ${summary.count} 个插件：${summary.passed} 通过，${summary.failed} 阻断，总耗时 ${summary.durationMs}ms\n`)
  process.exit(failed > 0 ? 2 : 0)
}
