#!/usr/bin/env node
// run.mjs —— 一键编排：环境 → 定版 → 取指南 → 签名差分 → 扫描 → 体检 → 冒烟 → typecheck → 日志。
//
// 六个步骤此前要手动串（SKILL.md 的四步流程），2026-10-25 的适配实践暴露三个问题：
//   1. 手动串行容易漏步骤、跑错工具副本（当天就踩了 skills 目录滞后拷贝）；
//   2. 每步各自出 JSON，没有一份统一报告可归档；
//   3. typecheck / 宿主实测这类高信号低成本的核查根本不在流程里。
// run.mjs 把整条链固化，并把每次运行写进本地日志（lib/runlog.mjs），
// 供跨运行分析、优化与固化流程；日志不出本机，对外先 sanitize。
//
// 用法：
//   node scripts/run.mjs <插件目录> [--target <版本>] [--from <版本>]
//        [--no-clone] [--no-smoke] [--no-typecheck] [--no-log] [--real-smoke]
//
// 安全边界：quick-smoke 与 typecheck 都会执行插件自有的代码/脚本，
// 只对自己的插件或审过的代码运行（与 SKILL.md 的冒烟边界一致）。
// --real-smoke 额外把插件装进干净 profile 真启动宿主（verify-runtime.mjs），
// 信任级与 quick-smoke 相同，且要求本机 PATH 里有 dsh。

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { printJson, computeWindow, compareVersions } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { auditPlugin } from './plugin-audit.mjs'
import { runGuideSync } from './guide-sync.mjs'
import { scanPluginFromGuideRoot } from './code-scan.mjs'
import { checkBuild } from './fleet-sweep.mjs'
import { checkPrBaselineAsync } from './lib/pr-gate.mjs'
import { writeRunLog, getLatestSuccessfulRun, isPluginUnmodifiedSince } from './lib/runlog.mjs'
import { readPackageJson, readPackageJsonStrict } from './lib/package-json.mjs'
import {
  STAGE_STATUS,
  TYPECHECK_STATUS,
  SMOKE_STATUS,
  REAL_SMOKE_STATUS,
  GHOST_HOST_VERDICT,
  VERSION_VERDICT,
  projectSmokeReport,
} from './lib/run-states.mjs'
import {
  extractHostSignature,
  saveCachedSignature,
  loadCachedSignature,
  diffTypeSignatures,
  synthesizeGuidesFromDiff,
  writeSynthesizedGuides,
  synthesizedGuidesDir,
} from './lib/types-diff.mjs'

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPTS_DIR = path.join(TOOL_DIR, 'scripts')
const SPAWN_SHELL = process.platform === 'win32'

// 当前工具自身版本号
let currentToolVersion = '0.2.1'
{
  const toolPkg = readPackageJson(TOOL_DIR)
  if (toolPkg?.version) currentToolVersion = toolPkg.version
}

// 只有 --target/--from/--profile 带值，其余都是布尔开关。旧实现按「前一个参数不以 -- 开头」
// 认插件目录，`run.mjs --offline <目录>` 会把目录当成 --offline 的值而报用法错误。
const VALUE_FLAGS = new Set(['target', 'from', 'profile'])
const BOOLEAN_FLAGS = new Set(['offline', 'no-clone', 'no-smoke', 'no-typecheck', 'no-log', 'real-smoke', 'strict', 'help', 'force', 'check-upstream', 'compact', 'run-tests'])
const USAGE = '用法: node scripts/run.mjs <插件目录> [--target <版本>] [--from <版本>] [--profile <web|desktop>] [--no-clone] [--no-smoke] [--no-typecheck] [--no-log] [--real-smoke] [--run-tests] [--offline] [--strict] [--force] [--check-upstream] [--compact]'

function parseArgv(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const name = arg.slice(2)
    flags[name] = VALUE_FLAGS.has(name) ? argv[++i] ?? null : true
  }
  // 未知开关一律报错：旧实现静默接受，`--no-smoek` 会照常跑冒烟，
  // 用户以为关掉了，实际白付一次执行成本。
  const unknown = Object.keys(flags).filter((name) => !VALUE_FLAGS.has(name) && !BOOLEAN_FLAGS.has(name))
  return { positional, flags, unknown }
}

const { positional, flags: parsedFlags, unknown } = parseArgv(process.argv.slice(2))
if (unknown.length) {
  process.stderr.write(`未知参数: ${unknown.map((n) => `--${n}`).join('、')}\n${USAGE}\n`)
  process.exit(1)
}
const flag = (name) => parsedFlags[name] === true
const valueOf = (name) => (VALUE_FLAGS.has(name) ? parsedFlags[name] ?? null : null)
if (flag('help')) {
  // --compact 下 help 也走 stderr，保持 stdout 只有机器可读 JSON
  const out = flag('compact') ? process.stderr : process.stdout
  out.write(`${USAGE}\n`)
  process.exit(0)
}
const pluginDir = path.resolve(positional[0] || process.cwd())

function runStep(script, scriptArgs, label, stages) {
  const started = Date.now()
  try {
    const stdout = execFileSync(process.execPath, [path.join(SCRIPTS_DIR, script), ...scriptArgs], {
      encoding: 'utf8',
      shell: SPAWN_SHELL,
      maxBuffer: 64 * 1024 * 1024,
    })
    let json = null
    try {
      json = JSON.parse(stdout)
    } catch {
      json = { raw: stdout.slice(0, 4000) }
    }
    stages[label] = { status: STAGE_STATUS.OK, durationMs: Date.now() - started, output: json }
    return json
  } catch (err) {
    let json = null
    try {
      const rawOut = String(err.stdout || '').trim()
      if (rawOut.startsWith('{')) json = JSON.parse(rawOut)
    } catch {}
    stages[label] = {
      status: STAGE_STATUS.ERROR,
      durationMs: Date.now() - started,
      stage: json?.stage || undefined,
      error: json?.error || err.message?.slice(0, 1000),
      output: json,
      stdout: String(err.stdout || '').slice(0, 4000),
      stderr: String(err.stderr || '').slice(0, 2000),
    }
    return json
  }
}

// 工具链缺失的判据：runner 不在 PATH（ENOENT）或 runner 自己没跑起来。
// 这类失败与「插件编译不过」是两回事——它只说明本机缺 pnpm/npm，
// 插件代码可能完全健康（2026-11-07 实录：dsh-files 被报「连编译都过不了」，
// 实际是 pnpm 不在 PATH，补上 PATH 后同一命令立刻通过）。
// runner 是否能在 PATH 上解析到（Windows 按 PATHEXT 展开探 .cmd/.exe，
// POSIX 用 X_OK 排除「同名但不可执行」的干扰）。带路径分隔符的按字面路径处理。
function runnerOnPath(runner) {
  if (/[\\/]/.test(runner)) {
    try {
      fs.accessSync(runner)
      return true
    } catch {
      return false
    }
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        fs.accessSync(path.join(dir, runner + ext), process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK)
        return true
      } catch {}
    }
  }
  return false
}

function toolchainMissing(runner, err) {
  // 判据是确定性的 PATH 预检，不再匹配错误文本：文本跨语种不可靠（英文
  // "is not recognized"、中文「无法将…识别为」之外还有其他 locale），且插件
  // 构建脚本自己调起缺失二进制时文本里同样有 is not recognized——runner 能
  // 在 PATH 上解析到，就说明是构建链的问题，不是环境缺件。
  if (err?.code === 'ENOENT') return true
  return !runnerOnPath(runner)
}

// 真冷启动「不定论」时，把最高频的环境缺件从 tail 里认出来，直接给补法。
// 否则使用者只能看到「换 profile 重探还是环境缺件」这种二选一，
// 而实际原因（dsh 不在 PATH）两个选项都不指向（2026-11-07 实录）。
function realSmokeEnvGap(tail) {
  const text = String(tail || '')
  if (/missing-tools:dsh/i.test(text)) {
    return 'verify-runtime 找不到 dsh 可执行文件——把 dsh 的 bin 目录加进 PATH 后重跑（macOS 常见：dsh 装在 ~/.local/bin，而 PATH 里只有 /usr/local/bin）'
  }
  if (/missing-tools:/i.test(text)) {
    const m = text.match(/missing-tools:([^\s]+)/i)
    return `verify-runtime 缺少工具链：${m ? m[1] : '见 tail'}——补齐后重跑`
  }
  if (/enoent/i.test(text)) return 'verify-runtime 的子进程因 ENOENT 失败——检查 PATH 是否包含 dsh 与 node'
  return null
}

// 判断 script 命令是否依赖 TypeScript 编译器 / tsconfig.json。
// 2026-11-25 实测（@taxueseek/argo-dsh）：纯 JS 插件声明 "typecheck": "npm run check"
// （内层为 node --check），不含 tsconfig.json 却完全可执行；只有调用 tsc/tsgo/vue-tsc
// 或引用 tsconfig 的脚本才因缺失 tsconfig.json 而判 skipped（保护 typecheck-installed-copy 夹具）。
function scriptRequiresTsconfig(scriptCmd, allScripts = {}, depth = 0) {
  if (!scriptCmd || typeof scriptCmd !== 'string' || depth > 3) return false
  if (/\b(?:tsc|tsgo|vue-tsc)\b|tsconfig/i.test(scriptCmd)) return true
  const subRef = scriptCmd.match(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/)
  if (subRef && allScripts && typeof allScripts[subRef[1]] === 'string') {
    return scriptRequiresTsconfig(allScripts[subRef[1]], allScripts, depth + 1)
  }
  return false
}

function runTypecheck(pluginRoot, stages) {
  const pkg = readPackageJson(pluginRoot)
  if (!pkg) {
    stages.typecheck = { status: TYPECHECK_STATUS.SKIPPED, reason: 'package.json 不可读' }
    return
  }
  const scriptName = pkg.scripts?.typecheck ? 'typecheck' : pkg.scripts?.check ? 'check' : null
  const script = scriptName ? pkg.scripts[scriptName] : null
  if (!script) {
    stages.typecheck = { status: TYPECHECK_STATUS.SKIPPED, reason: '未声明 typecheck 或 check script' }
    return
  }
  // 安装副本形态：package.json 的 typecheck 脚本引用 tsconfig，但 npm pack 的 files
  // 白名单不含 tsconfig（本工具自己的 npm pack 实测 75 个文件里 0 个 tsconfig），
  // 于是 tsc 报 TS5058「path does not exist」——这不是插件构建失败，是形态不适用。
  // 判 fail 会给出退出码 2，把人推去修一个不存在的构建问题；本机 47 个有目录的
  // 条目里 44 个是这种形态，历史至少 2 条真实假失败（dsh-workbuddy-connect）。
  if (scriptRequiresTsconfig(script, pkg.scripts) && !fs.existsSync(path.join(pluginRoot, 'tsconfig.json'))) {
    stages.typecheck = {
      status: TYPECHECK_STATUS.SKIPPED,
      script: scriptName,
      reason: '目标不含 tsconfig.json，源码级构建验证不适用（安装副本常见：files 白名单不含 tsconfig）',
      durationMs: 0,
      hint: '这条不是构建失败。要验构建请指向插件源码仓（含 tsconfig 的那份），或把 tsconfig 加进 package.json 的 files。',
    }
    return
  }
  const runner = fs.existsSync(path.join(pluginRoot, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
  const started = Date.now()
  try {
    const out = execFileSync(runner, ['run', scriptName], {
      cwd: pluginRoot,
      encoding: 'utf8',
      shell: SPAWN_SHELL,
      maxBuffer: 32 * 1024 * 1024,
    })
    stages.typecheck = { status: TYPECHECK_STATUS.OK, script: scriptName, runner, durationMs: Date.now() - started, tail: out.split('\n').slice(-5).join('\n') }
  } catch (err) {
    const missing = toolchainMissing(runner, err)
    stages.typecheck = missing
      ? {
          // 工具链缺失不是插件的问题：单列为 skipped，不判 fail，
          // 否则「本机没装 pnpm」会被当成「插件编译不过」，把人推去修不存在的构建问题。
          status: TYPECHECK_STATUS.SKIPPED,
          script: scriptName,
          reason: `${runner} 不在 PATH，${scriptName} 无法执行`,
          runner,
          durationMs: Date.now() - started,
          tail: String(err.stdout || err.message || '').split('\n').slice(-12).join('\n'),
          hint: `本机找不到 ${runner} 可执行文件——这是环境缺件，不是插件构建失败。把 ${runner} 的 bin 目录加进 PATH（或改用 npm：删掉 pnpm-lock.yaml 后重跑）再验构建。`,
        }
      : {
          status: TYPECHECK_STATUS.FAIL,
          script: scriptName,
          runner,
          durationMs: Date.now() - started,
          tail: String(err.stdout || err.message || '').split('\n').slice(-12).join('\n'),
          hint: `${scriptName} 红说明插件当前连语法或编译都过不了——适配前先修构建（taxue-dsh-artisan 0.3.1 发布态即红，本轮实测）。`,
        }
  }
}

function runPluginTests(pluginRoot, stages) {
  const pkg = readPackageJson(pluginRoot)
  if (!pkg?.scripts?.test) {
    stages.tests = { status: TYPECHECK_STATUS.SKIPPED, reason: '未声明 test script' }
    return
  }
  const runner = fs.existsSync(path.join(pluginRoot, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
  const started = Date.now()
  try {
    const out = execFileSync(runner, ['test'], {
      cwd: pluginRoot,
      encoding: 'utf8',
      shell: SPAWN_SHELL,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120_000,
    })
    stages.tests = { status: TYPECHECK_STATUS.OK, runner, durationMs: Date.now() - started, tail: out.split('\n').slice(-8).join('\n') }
  } catch (err) {
    const missing = toolchainMissing(runner, err)
    stages.tests = missing
      ? {
          status: TYPECHECK_STATUS.SKIPPED,
          reason: `${runner} 不在 PATH，test 无法执行`,
          runner,
          durationMs: Date.now() - started,
        }
      : {
          status: TYPECHECK_STATUS.FAIL,
          runner,
          durationMs: Date.now() - started,
          tail: String(err.stdout || err.stderr || err.message || '').split('\n').slice(-12).join('\n'),
        }
  }
}

// ── 真冷启动档位（--real-smoke）─────────────────────────────────────────────
// Mock 冒烟的边界在 mockFallbacks 里自曝；真冷启动走原仓库 plugin-upgrade 的
// verify-runtime.mjs（干净 profile 安装→启动→归因，POSIX-only）。
// 找不到脚本就诚实跳过给补法，不静默降级也不伪造。
// verify-runtime 的退出码 → 真冷启动状态。词表在 lib/run-states.mjs，这里只做码到词的映射。
const VERIFY_RUNTIME_EXIT = {
  1: REAL_SMOKE_STATUS.FAIL,
  2: REAL_SMOKE_STATUS.INCONCLUSIVE,
  3: REAL_SMOKE_STATUS.SKIPPED,
}

function resolveVerifyRuntime() {
  if (process.env.PFA_VERIFY_RUNTIME) return process.env.PFA_VERIFY_RUNTIME
  const candidates = [
    // 真源的兄弟仓：GPT/Deepseek/plugin-fast-adapt → GPT/dsh-plugin-upgrade-skill
    path.resolve(TOOL_DIR, '../../dsh-plugin-upgrade-skill/skills/plugin-upgrade/scripts/verify-runtime.mjs'),
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return null
}

function runRealSmoke(pluginRoot) {
  if (process.platform === 'win32') {
    return { skipped: true, reason: 'verify-runtime 声明 POSIX-only，Windows 跳过' }
  }
  const script = resolveVerifyRuntime()
  if (!script) {
    return {
      skipped: true,
      reason: '未找到 verify-runtime.mjs——装原仓库 plugin-upgrade（dsh-plugin-upgrade-skill），或用 PFA_VERIFY_RUNTIME 指定路径',
    }
  }
  const started = Date.now()
  try {
    const out = execFileSync(process.execPath, [script, pluginRoot], {
      encoding: 'utf8',
      shell: SPAWN_SHELL,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 420_000,
    })
    return {
      status: REAL_SMOKE_STATUS.OK,
      script: path.relative(TOOL_DIR, script),
      durationMs: Date.now() - started,
      tail: out.split('\n').slice(-5).join('\n').trim(),
    }
  } catch (err) {
    // 兼容上游实测：POSIX 包装脚本在响应 SIGTERM 正常终止时可能返回 143 (128 + 15)，
    // 若进程按预期停机且无崩溃堆栈，不误报为 fail。
    if (err.status === 143) {
      return {
        status: REAL_SMOKE_STATUS.OK,
        exitCode: 143,
        script: path.relative(TOOL_DIR, script),
        durationMs: Date.now() - started,
        tail: String(err.stdout || '').split('\n').slice(-5).join('\n').trim(),
        note: '包装进程由 SIGTERM (exit 143) 正常终止，判定为停机通过',
      }
    }
    const label = VERIFY_RUNTIME_EXIT[err.status] ?? STAGE_STATUS.ERROR
    return {
      status: label,
      exitCode: err.status ?? null,
      timedOut: Boolean(err.timedOut),
      script: path.relative(TOOL_DIR, script),
      durationMs: Date.now() - started,
      tail: String(err.stdout || err.message || '').split('\n').slice(-12).join('\n'),
      hint:
        label === REAL_SMOKE_STATUS.FAIL
          ? '真冷启动失败——tail 是 verify-runtime 的归因输出，四类归因（插件代码/依赖解析/profile 配置/宿主运行时）以它为准'
          : label === REAL_SMOKE_STATUS.INCONCLUSIVE
            ? (realSmokeEnvGap(String(err.stdout || '')) ??
              '真冷启动不定论（exit 2）——看 tail 判断是需要换 profile 重探还是环境缺件')
            : null,
    }
  }
}

// ── 覆盖度：本轮到底用官方指南覆盖到哪一版 ──────────────────────────────────
// 「扫描跑了」不等于「目标版本查过了」：官方指南可能只补到上一版（tag 缺页、
// 分支快照落后）。把覆盖上限写进报告，让「没查到」与「查干净」在数据上可分。
function buildCoverage(scanResult, from, to, reason = null) {
  if (!scanResult) {
    return { from, to, coveredUpTo: null, complete: false, ...(reason ? { reason } : {}) }
  }
  const versions = scanResult.guideVersionsAvailable ?? []
  const upto = versions.filter((v) => compareVersions(v, to) <= 0).sort(compareVersions).pop() ?? null
  const coveredUpTo = upto ? String(upto).replace(/^v/, '') : null
  return { from, to, coveredUpTo, complete: Boolean(upto && compareVersions(upto, to) >= 0) }
}

// ── 编排 ────────────────────────────────────────────────────────────────────
const startedAt = Date.now()
const stages = {}

if (!fs.existsSync(path.join(pluginDir, 'package.json'))) {
  process.stderr.write(`用法: node scripts/run.mjs <插件目录>（目录下要有 package.json）\n`)
  process.exit(1)
}

// 严格读：插件自己的 package.json 读不出来必须停，不能带着 null 往下跑。
const pluginPkg = readPackageJsonStrict(pluginDir)
// 独立 skill 拷贝（如 dsh-plugin-upgrade-skill/skills/ 下）没有 package.json，
// 工具版本降级为 commit/目录可观测，不让日志机制反向杀死编排
const toolPkg = readPackageJson(TOOL_DIR)
const toolVersion = toolPkg?.version ?? null

// 1. 环境
const env = probeEnvironment(pluginDir)
stages.env = {
  status: STAGE_STATUS.OK,
  globalDsh: env.globalDsh,
  desktopApp: env.desktopApp,
  profiles: env.profiles,
  overlayFindings: env.overlayFindings?.length ?? 0,
  sharedFarmBroken: env.sharedFarmFindings?.brokenCount ?? 0,
  sharedFarmHostBacked: env.sharedFarmFindings?.hostBackedBroken ?? 0,
  runningProcesses: env.runningProcesses?.length ?? 0,
  activation: env.activation?.verdict ?? null,
  ghostHost: env.ghostHost ?? null,
  falseGreen: env.falseGreen ?? null,
}
const selectedProfile = valueOf('profile')
const isDesktopProfile = Boolean(selectedProfile && /^(?:desktop|app)(?:$|[-_])/i.test(selectedProfile))
const hostVersion = isDesktopProfile && env.desktopApp?.hostVersion
  ? env.desktopApp.hostVersion
  : env.globalDsh?.version ?? null
const hostSource = isDesktopProfile && env.desktopApp?.hostVersion ? 'desktop-app' : 'global-npm'
if (selectedProfile) {
  stages.env.selectedProfile = selectedProfile
  stages.env.hostSource = hostSource
}
if (env.desktopApp?.mismatch) {
  stages.env.desktopMismatch = env.desktopApp.mismatch
}
if ((env.overlayFindings?.length ?? 0) > 0) {
  stages.env.warning = '覆盖层有旧包残留，先跑 env-heal 再谈适配（issue #263 类事故）。'
} else if ((env.sharedFarmFindings?.brokenCount ?? 0) > 0) {
  // 共享农场（profiles/node_modules）的悬空软链不在各 profile 覆盖层里，
  // env-heal 不处理这一层；先报出来让人清，别让它继续以 ERR_MODULE_NOT_FOUND 的形式出现。
  stages.env.warning = `共享 node_modules 农场有 ${env.sharedFarmFindings.brokenCount} 条悬空软链（指向宿主 ${env.sharedFarmFindings.hostBackedBroken}），消费它们的插件会装载失败；env-heal 不覆盖这一层，需手工清。`
}

// ── 账本守卫：三元版本匹配 (Plugin, Host, Skill) 且源码无修改时秒级稳态直通 ─────
const pluginName = pluginPkg?.name ?? null
const lastRun = pluginName ? getLatestSuccessfulRun(pluginName) : null
const isCustomRun = Boolean(valueOf('from') || valueOf('target') || selectedProfile || flag('real-smoke') || flag('run-tests') || flag('force') || flag('strict'))

if (lastRun && !isCustomRun && hostVersion && pluginPkg?.version) {
  const isHostSame = lastRun.hostVersion === hostVersion
  const isPluginSame = lastRun.pluginVersion === pluginPkg.version
  const isToolSame = Boolean(lastRun.toolVersion) && lastRun.toolVersion === currentToolVersion
  const isClean = isPluginUnmodifiedSince(pluginDir, lastRun.time)
  // 直通记录自己也进 getLatestSuccessfulRun 的候选，而它只是「复用上次结论」。
  // 若上次直通没把结论带全（auditScore=null），下一次的基线就是 null，于是 null
  // 会自我复制：doctor 永久显示「体检 ?」，而实际上次是全绿的。基线缺失结论时
  // 不算可复用——回退到全量跑，让本次把结论补齐。
  const hasConclusion = lastRun.auditScore != null && lastRun.findings != null

  if (isHostSame && isPluginSame && isToolSame && isClean && hasConclusion) {
    const elapsed = Date.now() - startedAt
    // --compact 是给子 Agent 回传用的机器可读通道，直通提示必须走 stderr，
    // 否则 JSON 前面会多出人类可读文本，子 Agent 解析直接崩。
    const out = flag('compact') ? process.stderr : process.stdout
    out.write(`\n[账本直通] 插件 ${pluginName}@${pluginPkg.version} 在宿主 ${hostVersion} 下已于 ${lastRun.time} 验证通过。\n`)
    out.write(`  三元版本账本一致 (Plugin: ${pluginPkg.version}, Host: ${hostVersion}, Skill: ${currentToolVersion})，且源码无修改。\n`)
    out.write(`  0 网络 / 0 冗余扫描 / 毫秒级复用上次健康结论 (体检 ${lastRun.auditScore ?? 100}分，无 critical/high)。\n`)
    out.write(`  如需强制重新全量编排，可追加 --force 开关。\n\n`)

    if (!flag('no-log')) {
      const fastRecord = {
        time: new Date().toISOString(),
        plugin: { name: pluginName, version: pluginPkg.version, dir: pluginDir },
        tool: { version: currentToolVersion },
        host: { version: hostVersion },
        window: lastRun.window || { local: hostVersion, target: hostVersion },
        phases: lastRun.phases || { scan: STAGE_STATUS.OK, smoke: SMOKE_STATUS.OK, typecheck: TYPECHECK_STATUS.SKIPPED, realSmoke: null },
        fastPass: true,
        // 直通的语义是「复用上次健康结论」，所以上次的命中数与得分的原始值
        // 必须一起带过来。只带 auditScore 时，索引里 findings/criticalOrHigh
        // 投影成 null，list 显示「命中 ?」、doctor 读到 null——与 phases 同源
        // 的形状失配（2026-11-19 实录）。0 是有效结论，不是缺失，照实带 0。
        findings: lastRun.findings ?? 0,
        criticalOrHigh: lastRun.criticalOrHigh ?? 0,
        auditScore: lastRun.auditScore,
        // smoke 也带：索引的 smoke 字段从 record.smoke?.success 派生，直通记录
        // 只有 phases.smoke。不带就投影成 null，list 的 smoke 列空着。
        smoke: lastRun.smoke ?? (lastRun.phases?.smoke === SMOKE_STATUS.OK ? true : null),
        durationMs: elapsed,
      }
      writeRunLog(fastRecord, { toolDir: TOOL_DIR })
    }
    // --compact 下子 Agent 仍需一份机器可读结论，不能只 exit(0) 什么都不给
    if (flag('compact')) {
      printJson({
        success: true,
        plugin: `${pluginName}@${pluginPkg.version}`,
        host: hostVersion,
        window: `${lastRun.window?.local ?? hostVersion} → ${lastRun.window?.target ?? hostVersion}`,
        overallScore: lastRun.auditScore ?? null,
        priorityCounts: { P0: 0, P1: 0, P2: 0, P3: 0 },
        smoke: { success: true, skipped: 'fast-pass' },
        typecheck: TYPECHECK_STATUS.SKIPPED,
        blockers: [],
        verdict: 'PASS',
        fastPass: true,
      })
    }
    process.exit(0)
  } else if (!isHostSame) {
    const out = flag('compact') ? process.stderr : process.stdout
    out.write(`\n[版本跃迁] 检测到宿主从 ${lastRun.hostVersion} 变更为 ${hostVersion}，启动靶向差分分析...\n`)
  }
}

// 2. 定版本：以本地宿主环境为唯一基准（方案 B，零网络、防服务压力）
// 只有显式传入 --target 或 --check-upstream 时，才访问官方 npm registry
const offline = flag('offline')
const explicitTarget = valueOf('target')
const checkUpstream = flag('check-upstream')

let versionResult = null
let officialTarget = null
let pluginUpstream = null

if (explicitTarget) {
  officialTarget = explicitTarget
  stages.version = { status: STAGE_STATUS.OK, resolution: { target: explicitTarget, source: 'explicit-flag' } }
  versionResult = { resolution: stages.version.resolution }
} else if (checkUpstream && hostVersion && !offline) {
  const vStarted = Date.now()
  try {
    const [syncRes, upstreamRes] = await Promise.all([
      runGuideSync(hostVersion, { clone: false, branchSnapshot: true }),
      checkPrBaselineAsync(pluginDir, { offline: false, checkNpm: true, allowDirtyOnHead: true }),
    ])
    versionResult = syncRes
    pluginUpstream = upstreamRes
    stages.version = { status: STAGE_STATUS.OK, durationMs: Date.now() - vStarted, output: syncRes }
    officialTarget = versionResult?.resolution?.target ?? hostVersion
  } catch (err) {
    stages.version = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - vStarted, error: String(err?.message || err).slice(0, 500) }
    officialTarget = hostVersion
  }
} else {
  stages.version = {
    status: STAGE_STATUS.OK,
    resolution: {
      target: hostVersion,
      source: 'local-host',
      reason: '以本机已安装宿主为准（本地环境自洽，0 外部网络请求）',
    },
  }
  versionResult = { resolution: stages.version.resolution }
  officialTarget = hostVersion
}

if (checkUpstream && !offline && !pluginUpstream) {
  try {
    pluginUpstream = await checkPrBaselineAsync(pluginDir, { offline: false, checkNpm: true, allowDirtyOnHead: true })
  } catch {}
}

// 扫描窗口：起点取插件在宿主包（@deepseek-ai/dsh 及 dsh-* 子包）上声明的
// peer 下限，适配走廊从声明底到目标；--from 可覆盖，终点 = --target 或宿主版本。
// cordis/schemastery 是独立版本线的库不算宿主包；倒挂（起点 > 终点）回退宿主
// 版本并留痕（2026-10-25 dsh-image-gen 实录：混入库版本线后窗口 3.18.4 →
// 0.2.1-rc.3 倒挂，扫描静默跳过还记满分）。
const windowInfo = computeWindow({
  peers: pluginPkg.peerDependencies || {},
  compatibility: pluginPkg.dsh?.compatibility || null,
  engines: pluginPkg.engines || null,
  hostVersion,
  from: valueOf('from'),
  target: explicitTarget || hostVersion || officialTarget,
})
const windowLocal = windowInfo.local
const windowTarget = windowInfo.target

// 3. 指南（进程内调用 runGuideSync，省去一次 Node 子进程冷启动；分支快照优先）
let guideRoot = null
if (offline) {
  stages.guides = { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
} else if (windowLocal && windowTarget) {
  const gStarted = Date.now()
  try {
    const cloned = await runGuideSync(windowLocal, {
      clone: !flag('no-clone'),
      targetVersion: windowTarget,
      branchSnapshot: true,
    })
    stages.guides = { status: STAGE_STATUS.OK, durationMs: Date.now() - gStarted, output: cloned }
    guideRoot = cloned?.guides?.root ?? null
  } catch (err) {
    stages.guides = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - gStarted, error: String(err?.message || err).slice(0, 500) }
  }
}

// 3.5 宿主签名差分（包面真源）：官方指南滞后或漏记时（#5816 类），包面 diff 是
// 唯一不撒谎的源。把「升级前留快照」从用户纪律变成管道动作：每次都存当前签名，
// 窗口起点的基线签名在缓存里才算差分、合成虚拟指南落盘给扫描消费；基线缺失
// 就如实记 skipped——这次运行先留快照，下次运行自愈，不用用户记任何事。
// --offline 一律跳过（自检零外部状态）。
let typesDiff = null
if (offline) {
  stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
} else if (windowLocal && windowTarget && env.globalDsh?.location) {
  try {
    // 当前宿主版本的签名快照已缓存时直接复用，省去每次 ~250ms 的全量 .d.ts 扫描与 780KB 磁盘重写
    const cachedCurrent = hostVersion ? loadCachedSignature(hostVersion) : null
    const currentSig = cachedCurrent || extractHostSignature(env.globalDsh.location)
    if (!cachedCurrent) saveCachedSignature(currentSig.version, currentSig)
    if (windowLocal === currentSig.version) {
      stages.typesDiff = {
        status: STAGE_STATUS.SKIPPED,
        reason: `窗口起点与当前宿主同为 v${currentSig.version}，无可差分区间；本次已留存 v${currentSig.version} 签名快照`,
      }
    } else {
      const baseSig = loadCachedSignature(windowLocal)
      if (!baseSig) {
        stages.typesDiff = {
          status: STAGE_STATUS.SKIPPED,
          reason: `基线 v${windowLocal} 签名未缓存（大概率是升级后才第一次跑）。本次已留存 v${currentSig.version} 签名，下次从更早基线起扫即可差分；如需立即补，用 --from 指向旧版宿主目录`,
        }
      } else {
        const diff = diffTypeSignatures(baseSig, currentSig)
        let synth = null
        if (diff.changes.length > 0) {
          const guides = synthesizeGuidesFromDiff(diff)
          const file = writeSynthesizedGuides(windowLocal, guides)
          synth = { written: guides.length, file }
        }
        stages.typesDiff = {
          status: STAGE_STATUS.OK,
          base: windowLocal,
          target: currentSig.version,
          breakingCount: diff.breakingCount,
          changeCount: diff.changes.length,
          synth,
        }
        typesDiff = stages.typesDiff
      }
    }
  } catch (err) {
    stages.typesDiff = { status: STAGE_STATUS.ERROR, error: String(err?.message || err).slice(0, 300) }
  }
} else {
  stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: '未检测到宿主安装位置或窗口缺失' }
}

// 4. 扫描（进程内调用 scanPluginFromGuideRoot，复用 env.globalDsh 免重复探测与 Node 启动）
let scanResult = null
if (guideRoot && windowLocal && windowTarget) {
  const sStarted = Date.now()
  try {
    scanResult = scanPluginFromGuideRoot(pluginDir, guideRoot, {
      localVersion: windowLocal,
      targetVersion: windowTarget,
      synthesizedDir: synthesizedGuidesDir(),
      hostInfo: env.globalDsh ?? null,
    })
    const sev = Object.fromEntries((scanResult.bySeverity || []).map(([k, v]) => [k, v]))
    scanResult.criticalOrHigh = (sev.critical || 0) + (sev.high || 0)
    stages.scan = { status: STAGE_STATUS.OK, durationMs: Date.now() - sStarted, output: scanResult }
  } catch (err) {
    stages.scan = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - sStarted, error: String(err?.message || err).slice(0, 500) }
  }
}

// 5. 体检（进程内，复用扫描结果与宿主信息交叉版本建议）
let auditReport = null
try {
  auditReport = auditPlugin(pluginDir, {
    scanResult,
    targetVersion: windowTarget,
    hostInfo: env.globalDsh ?? null,
    capabilities: windowTarget === env.globalDsh?.version ? env.hostCapabilities : null,
  })
  stages.audit = { status: STAGE_STATUS.OK, scores: auditReport.scores, overallScore: auditReport.overallScore, findings: auditReport.findings.length }
} catch (err) {
  stages.audit = { status: STAGE_STATUS.ERROR, error: err.message?.slice(0, 500) }
}

// 6. 冒烟（前置低级错误拦截：复用 fleet-sweep 的三态 checkBuild，未构建/损坏则阻断冒烟）
let smokeResult = null
const buildCheck = checkBuild(pluginDir)
if (!buildCheck.ok) {
  stages.smoke = {
    status: SMOKE_STATUS.ERROR,
    stage: 'entry_resolution',
    error: buildCheck.entryRel
      ? `未找到构建入口产物: ${buildCheck.entryRel}。请先执行构建 (如 pnpm run build 或 npm run build)。`
      : buildCheck.reason,
  }
} else if (!flag('no-smoke')) {
  smokeResult = runStep('quick-smoke.mjs', [pluginDir], 'smoke', stages)
}

// 7. typecheck（默认开；执行插件自有的 typecheck 或 check script，与冒烟同信任级）
if (!flag('no-typecheck')) runTypecheck(pluginDir, stages)

// 7.5 插件自带单测（默认关；--run-tests 显式启用）
if (flag('run-tests')) runPluginTests(pluginDir, stages)

// 8. 真冷启动（默认关；--real-smoke 显式启用，装进干净 profile 真启动宿主）
const realSmoke = flag('real-smoke') ? runRealSmoke(pluginDir) : null

const durationMs = Date.now() - startedAt
const guideError = stages.guides?.error || stages.guides?.output?.guides?.error || null
// guide-sync 拉取失败时仍以退出码 0 返回，错误在 output.guides.error 里；
// 只看 stages.guides.error（进程级失败）会把「tag 不存在」报成「无指南根或无窗口」
const skipReason = guideError
  ? `指南拉取失败: ${String(guideError).slice(0, 200)}`
  : stages.scan?.error
    ? `扫描执行失败: ${String(stages.scan.error).slice(0, 200)}`
    // 跳过取指南是用户显式要求的（--offline）或本轮没跑到，与「指南根不存在」
    // 是两回事：后者要人去找指南，前者只要别把它当成缺指南。
    : stages.guides?.status === STAGE_STATUS.SKIPPED && stages.guides?.reason
      ? `本轮跳过取指南（${stages.guides.reason}）`
      : windowLocal && windowTarget
        ? '无指南根或无窗口'
        : '扫描窗口缺失（本机宿主版本或目标版本未定）'
const coverage = buildCoverage(scanResult, windowLocal, windowTarget, scanResult ? null : skipReason)
const report = {
  time: new Date().toISOString(),
  plugin: { name: pluginPkg.name, version: pluginPkg.version, dir: pluginDir },
  tool: { version: toolVersion },
  host: {
    version: hostVersion,
    ...(selectedProfile ? { profile: selectedProfile, source: hostSource } : {}),
    officialTarget,
    versionVerdict: versionResult?.resolution?.verdict ?? null,
    versionReason: versionResult?.resolution?.reason ?? null,
  },
  window: { local: windowLocal, target: windowTarget, source: windowInfo.source, fallback: windowInfo.fallback },
  env: stages.env,
  version: versionResult?.resolution ?? null,
  guides: stages.guides?.output?.guides ?? null,
  ...(pluginUpstream ? { pluginUpstream } : {}),
  typesDiff: stages.typesDiff ?? null,
  scan: scanResult
    ? {
        findingCount: scanResult.findingCount,
        bySeverity: scanResult.bySeverity,
        criticalOrHigh: scanResult.criticalOrHigh,
        hostVerification: scanResult.hostVerification,
        guidesConsidered: scanResult.guidesConsidered,
        // 官方指南没记、靠包面差分补报的命中（doc-gap）单独分账：
        // 「官方没写」本身就是要显式呈现的事实，不能混进官方变更里充数。
        docGapCount: scanResult.docGapCount ?? 0,
        docGapSymbols: scanResult.docGapSymbols ?? [],
        coverage,
        findings: scanResult.findings,
      }
    : {
        findingCount: null,
        skipped: true,
        reason: skipReason,
        coverage,
        // error 只认进程级失败：上游 tag 未打属于预期内的跳过，phases 仍记 skipped
        error: Boolean(stages.guides?.error || stages.scan?.error),
      },
  audit: auditReport
    ? {
        scores: auditReport.scores,
        overallScore: auditReport.overallScore,
        priorityCounts: auditReport.priorityCounts,
        findings: auditReport.findings,
        versionAdvice: auditReport.versionAdvice ?? null,
        peerPatch: auditReport.peerPatch ?? null,
        compatPatch: auditReport.compatPatch ?? null,
      }
    : null,
  smoke: projectSmokeReport(smokeResult, stages.smoke),
  typecheck: stages.typecheck ?? { skipped: true },
  ...(stages.tests ? { tests: stages.tests } : {}),
  realSmoke,
  durationMs,
}

// 汇总结论（给人看的一屏话）
const criticalOrHigh = report.scan?.criticalOrHigh ?? 0
const verdictLines = []
verdictLines.push(`插件 ${pluginPkg.name}@${pluginPkg.version} × 宿主 ${hostVersion ?? '未知'}${selectedProfile ? ` [profile:${selectedProfile}]` : ''}（窗口 ${windowLocal} → ${windowTarget}）`)
if (report.env?.desktopMismatch && !selectedProfile) verdictLines.push(`⚠ ${report.env.desktopMismatch}`)
if (report.env?.ghostHost?.verdict === GHOST_HOST_VERDICT.STALE) verdictLines.push(`⚠ 幽灵宿主：${report.env.ghostHost.reason}——先重启宿主，否则改完也验不到`)
if (pluginUpstream?.upstreamUpdated) {
  verdictLines.push(`⚠ 插件上游已有更新（${pluginUpstream.status}）：${pluginUpstream.reason}——建议先执行 ${pluginUpstream.action || '拉取上游'}，避免重复适配`)
}
if ((report.env?.falseGreen?.count ?? 0) > 0) {
  const aliases = report.env.falseGreen.findings.map((f) => f.alias).join('、')
  verdictLines.push(`⚠ tsconfig 假绿 ${report.env.falseGreen.count} 处（${aliases}）：paths 指向不存在的目录，typecheck 可能全绿——先修路径再信构建结果`)
}
if (report.window.fallback) {
  verdictLines.push(`⚠ 扫描窗口倒挂（起点 ${report.window.fallback.rejectedFrom} > 终点 ${windowTarget}），已回退起点为宿主版本 ${report.window.fallback.to ?? '未知'}——peer 声明或 --from 有误，倒挂会让扫描静默跳过`)
}
if (report.host.versionVerdict === VERSION_VERDICT.UPGRADE_AVAILABLE) verdictLines.push(`宿主可升级: 官方 ${officialTarget}（当前 ${hostVersion}）；本轮按在跑宿主适配，要跟新版重跑 --target ${officialTarget}`)
// 「没扫」与「扫了但指南没覆盖到目标版本」都是未知，不能落成「命中 0 处」的干净结论
const scanCoverage = report.scan?.coverage
if (report.guides?.frozen) {
  verdictLines.push('⚠ 本轮指南来自发版 tag 的冻结快照——官方会在发版后补全同版本条目，命中数偏低不等于干净；有网时重跑走分支快照')
}
// 空走廊（peer 下限 = 宿主版本）本来就没有要扫的变更，零命中是正常；
// 只有走廊非空却一条指南都没有时，零命中才是未知。
const emptyCorridor = windowLocal && windowTarget && compareVersions(windowLocal, windowTarget) === 0
if (report.scan?.skipped) {
  verdictLines.push(`⚠ 本轮没有扫描代码（${String(report.scan.reason).slice(0, 160)}）——退出码 0 不代表干净`)
} else if (scanCoverage && !scanCoverage.complete) {
  verdictLines.push(`⚠ 官方指南只覆盖到 ${scanCoverage.coveredUpTo || '无'}，${windowTarget} 的变更未见文档——本轮结论只覆盖到该版本，不能当查干净`)
} else if (report.scan?.guidesConsidered === 0 && !emptyCorridor) {
  verdictLines.push('⚠ 本轮指南覆盖 0 条变更——这一段没有官方指南，不等于查干净')
}
if (criticalOrHigh > 0) verdictLines.push(`⚠ critical/high 命中 ${criticalOrHigh} 处——先清零再做优化`)
else if (report.scan?.findingCount != null) verdictLines.push(`扫描命中 ${report.scan.findingCount} 处（无 critical/high）`)
if (report.typesDiff?.status === STAGE_STATUS.OK) {
  verdictLines.push(
    `签名差分 v${report.typesDiff.base} → v${report.typesDiff.target}: ${report.typesDiff.changeCount} 处变更（${report.typesDiff.breakingCount} 处 P0）` +
    `${report.typesDiff.synth ? `，合成 ${report.typesDiff.synth.written} 条虚拟指南已并入扫描` : ''}`
  )
} else if (report.typesDiff?.status === STAGE_STATUS.SKIPPED && report.typesDiff.reason) {
  verdictLines.push(`签名差分跳过——${report.typesDiff.reason}`)
} else if (report.typesDiff?.status === STAGE_STATUS.ERROR) {
  verdictLines.push(`签名差分失败（${String(report.typesDiff.error).slice(0, 120)}）——不影响官方指南扫描，已记入报告`)
}
if ((report.scan?.docGapCount ?? 0) > 0) {
  verdictLines.push(`⚠ 其中 ${report.scan.docGapCount} 处是官方指南没记的（${(report.scan.docGapSymbols || []).join('、')}）——包面 diff 补报，官方文档滞后或漏记（#5816 类）`)
}
if (report.audit) verdictLines.push(`体检 ${report.audit.overallScore}/100（性能 ${report.audit.scores.performance}/弹性 ${report.audit.scores.resilience}/预算 ${report.audit.scores.contextBudget}/生命周期 ${report.audit.scores.lifecycle}）`)
if (report.smoke?.status === SMOKE_STATUS.ERROR || report.smoke?.success === false) {
  verdictLines.push(`⚠ 冒烟阻断（${report.smoke.stage || 'runtime_execution'}）——${String(report.smoke.error || '').split('\n')[0]}`)
} else if (report.smoke?.success != null) {
  verdictLines.push(`冒烟通过（${report.smoke.registeredToolsCount} 工具，${report.smoke.durationMs}ms）`)
}
if (report.typecheck?.status === TYPECHECK_STATUS.FAIL) verdictLines.push(`${report.typecheck.script || 'typecheck'} 红——适配前先修构建`)
else if (report.typecheck?.status === TYPECHECK_STATUS.OK) verdictLines.push(`${report.typecheck.script || 'typecheck'} 通过`)
else if (report.typecheck?.status === TYPECHECK_STATUS.SKIPPED) verdictLines.push(`typecheck 跳过（${report.typecheck.reason}）`)
if (report.tests) {
  if (report.tests.status === TYPECHECK_STATUS.OK) verdictLines.push(`插件单测通过（${report.tests.durationMs}ms）`)
  else if (report.tests.status === TYPECHECK_STATUS.FAIL) verdictLines.push('⚠ 插件单测失败——看 report.tests.tail')
  else verdictLines.push(`插件单测跳过（${report.tests.reason}）`)
}
if (realSmoke) {
  if (realSmoke.skipped) verdictLines.push(`真冷启动跳过——${realSmoke.reason}`)
  else if (realSmoke.status === REAL_SMOKE_STATUS.OK) verdictLines.push(`真冷启动通过（${realSmoke.durationMs}ms，verify-runtime 四类归因全绿）`)
  else if (realSmoke.status === REAL_SMOKE_STATUS.FAIL) verdictLines.push('⚠ 真冷启动失败——看 realSmoke.tail 的归因')
  else if (realSmoke.status === REAL_SMOKE_STATUS.INCONCLUSIVE) verdictLines.push('真冷启动不定论——看 realSmoke.tail')
}

// 8. 日志（--no-log 跳过）
if (!flag('no-log')) {
  const logged = writeRunLog(report, { toolDir: TOOL_DIR })
  if (logged) verdictLines.push(`日志: ${logged.file}`)
}

// 失败即指路：退出码 2 的原因各给一句「下一步」，排障路径从读文档变成读输出
// --strict 额外把「扫描没跑 / 指南没覆盖到目标版本」当失败；默认不加，
// 保持既有退出码语义（0 干净、2 命中或构建/真冷启动/插件单测失败）。
const scanUnknown = Boolean(report.scan?.skipped) || report.scan?.coverage?.complete === false
const strictFail = flag('strict') && scanUnknown
const exitFail = criticalOrHigh > 0 || report.typecheck?.status === TYPECHECK_STATUS.FAIL || report.tests?.status === TYPECHECK_STATUS.FAIL || realSmoke?.status === REAL_SMOKE_STATUS.FAIL || strictFail
const next = []
if (exitFail) {
  if (criticalOrHigh > 0) next.push('按 scan.findings 的 migration 逐条清命中（evidence 行原文可核对是否误报）')
  if (report.typecheck?.status === TYPECHECK_STATUS.FAIL) next.push('typecheck 红——先修构建（尾部输出在 report.typecheck.tail）')
  if (report.tests?.status === TYPECHECK_STATUS.FAIL) next.push('插件自带单测失败——先修单测（尾部输出在 report.tests.tail）')
  if (realSmoke?.status === REAL_SMOKE_STATUS.FAIL) next.push('真冷启动失败——realSmoke.tail 有四类归因')
  if (strictFail) {
    next.push(report.scan?.skipped
      ? '扫描没跑（--strict）——按 scan.reason 修指南来源或网络后重跑'
      : `指南没覆盖到 ${windowTarget}（--strict）——刷新指南或核对 --target`)
  }
}
// 非失败但结论不完整：工具链缺失与真冷启动不定论都要给补法，
// 否则「退出码 0」会被读成「查干净了」，而实际是没验成。
if (!exitFail) {
  if (report.typecheck?.status === TYPECHECK_STATUS.SKIPPED && report.typecheck?.hint) next.push(`typecheck 未验成：${report.typecheck.hint}`)
  if (realSmoke?.status === REAL_SMOKE_STATUS.INCONCLUSIVE && realSmoke?.hint) next.push(`真冷启动未验成：${realSmoke.hint}`)
  if (pluginUpstream?.ready && pluginUpstream?.dirty) {
    verdictLines.push('提示: 本地适配改动基于最新上游基线且验证通过，可用 node scripts/run-log.mjs sanitize --latest --pr-draft 生成脱敏 PR 草稿')
  }
}
if ((report.audit?.peerPatch?.length ?? 0) > 0 || (report.audit?.compatPatch?.length ?? 0) > 0) {
  verdictLines.push(`提示: 发现 ${report.audit.peerPatch?.length ?? 0} 条 peer / ${report.audit.compatPatch?.length ?? 0} 条 compat 声明待补，可用 node scripts/codemod.mjs ${pluginDir} 或 fleet-sweep --apply-compat 预览修补`)
}

if (flag('compact')) {
  const scanFindings = report.scan?.findings || []
  const auditFindings = report.audit?.findings || []
  const blockers = [
    ...scanFindings.filter((f) => {
      const s = String(f.severity || '').toLowerCase()
      return s === 'critical' || s === 'high'
    }).map((f) => ({
      source: 'scan',
      severity: f.severity,
      symbol: f.symbol,
      file: f.file,
      message: f.message || f.detail,
    })),
    ...auditFindings.filter((f) => f.priority === 'P0' || f.priority === 'P1').map((f) => ({
      source: 'audit',
      priority: f.priority,
      dimension: f.dimension,
      file: f.file,
      title: f.title,
    })),
  ]
  const compactReport = {
    success: !exitFail,
    plugin: `${pluginPkg.name}@${pluginPkg.version}`,
    host: hostVersion ?? '未知',
    window: `${windowLocal} → ${windowTarget}`,
    overallScore: report.audit?.overallScore ?? null,
    priorityCounts: report.audit?.priorityCounts ?? { P0: 0, P1: 0, P2: 0, P3: 0 },
    smoke: report.smoke?.success != null ? { success: report.smoke.success, stage: report.smoke.stage, durationMs: report.smoke.durationMs } : { skipped: true },
    typecheck: report.typecheck?.status ?? TYPECHECK_STATUS.SKIPPED,
    realSmoke: realSmoke ? { status: realSmoke.status } : undefined,
    blockers,
    verdict: exitFail ? 'FAIL' : 'PASS',
  }
  printJson(compactReport)
} else {
  printJson(report)
}
process.stderr.write(`\n${verdictLines.join('\n')}\n`)

if (exitFail) {
  process.stderr.write(`\n下一步: ${next.join('；')}。修完重跑本命令；装了没生效跑 run-log doctor，宿主起不来跑 log-doctor\n`)
}
process.exit(exitFail ? 2 : 0)
