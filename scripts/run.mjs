#!/usr/bin/env node
// run.mjs —— 一键编排：环境 → 定版 → 取指南 → 签名差分 → 扫描 → 体检 → 冒烟 → typecheck → 日志。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { printJson, computeWindow, compareVersions, criticalHighCounts } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { auditPlugin } from './plugin-audit.mjs'
import { runGuideSync } from './guide-sync.mjs'
import { scanPluginFromGuideRoot } from './code-scan.mjs'
import { runQuickSmoke } from './quick-smoke.mjs'
import { checkBuild } from './fleet-sweep.mjs'
import { checkPrBaselineAsync } from './lib/pr-gate.mjs'
import { writeRunLog, getLatestSuccessfulRun, isPluginUnmodifiedSince } from './lib/runlog.mjs'
import { readPackageJson, readPackageJsonStrict } from './lib/package-json.mjs'
import { STAGE_STATUS, TYPECHECK_STATUS, SMOKE_STATUS, REAL_SMOKE_STATUS, GHOST_HOST_VERDICT, VERSION_VERDICT, projectSmokeReport, isFailureStatus } from './lib/run-states.mjs'
import { extractHostSignature, saveCachedSignature, loadCachedSignature, diffTypeSignatures, synthesizeGuidesFromDiff, writeSynthesizedGuides, synthesizedGuidesDir, fetchVersionSignatureFromNpm } from './lib/types-diff.mjs'
import { listGuideVersions } from './lib/guide-parser.mjs'
import { createPluginSnapshot } from './lib/plugin-snapshot.mjs'
import { planCodemods, applyCodemodPlan } from './lib/codemod.mjs'
import { parseCliFlags } from './lib/usage.mjs'

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SPAWN_SHELL = process.platform === 'win32'
const toolPkg = readPackageJson(TOOL_DIR)
const toolVersion = toolPkg?.version ?? null
const currentToolVersion = toolVersion || '0.0.0'

const VALUE_FLAGS = ['target', 'from', 'profile']
const BOOLEAN_FLAGS = ['offline', 'no-clone', 'no-smoke', 'no-typecheck', 'no-log', 'real-smoke', 'strict', 'force', 'check-upstream', 'compact', 'run-tests', 'fix', 'apply', 'cua-plan']
const USAGE = '用法: node scripts/run.mjs <插件目录> [<插件目录2> ...] [--target <版本>] [--from <版本>] [--profile <web|desktop>] [--no-clone] [--no-smoke] [--no-typecheck] [--no-log] [--real-smoke] [--run-tests] [--fix [--apply]] [--cua-plan] [--offline] [--strict] [--force] [--check-upstream] [--compact]'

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

function runnerOnPath(runner) {
  if (/[\\/]/.test(runner)) { try { fs.accessSync(runner); return true } catch { return false } }
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';') : ['']
  const mode = process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) { try { fs.accessSync(path.join(dir, runner + ext), mode); return true } catch {} }
  }
  return false
}
const toolchainMissing = (runner, err) => err?.code === 'ENOENT' || !runnerOnPath(runner)

function scriptRequiresTsconfig(cmd, all = {}, depth = 0) {
  if (!cmd || typeof cmd !== 'string' || depth > 3) return false
  if (/\b(?:tsc|tsgo|vue-tsc|tsrs)\b|tsconfig/i.test(cmd)) return true
  const sub = cmd.match(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/)?.[1]
  return Boolean(sub && typeof all?.[sub] === 'string' && scriptRequiresTsconfig(all[sub], all, depth + 1))
}

function runNpmScript(pluginRoot, scriptName, { timeout } = {}) {
  const runner = fs.existsSync(path.join(pluginRoot, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
  const started = Date.now()
  try {
    const args = scriptName === 'test' ? ['test'] : ['run', scriptName]
    const out = execFileSync(runner, args, { cwd: pluginRoot, encoding: 'utf8', shell: SPAWN_SHELL, maxBuffer: 32 * 1024 * 1024, ...(timeout ? { timeout } : {}) })
    return { status: TYPECHECK_STATUS.OK, script: scriptName, runner, durationMs: Date.now() - started, tail: out.split('\n').slice(-8).join('\n') }
  } catch (err) {
    const tail = String(err.stdout || err.stderr || err.message || '').split('\n').slice(-12).join('\n')
    if (toolchainMissing(runner, err)) {
      return {
        status: TYPECHECK_STATUS.SKIPPED, script: scriptName, runner, durationMs: Date.now() - started, tail,
        reason: `${runner} 不在 PATH，${scriptName} 无法执行`,
        hint: `本机找不到 ${runner} 可执行文件——这是环境缺件，不是插件构建失败。把 ${runner} 的 bin 目录加进 PATH（或改用 npm：删掉 pnpm-lock.yaml 后重跑）再验构建。`,
      }
    }
    return { status: TYPECHECK_STATUS.FAIL, script: scriptName, runner, durationMs: Date.now() - started, tail, hint: `${scriptName} 红说明插件当前连语法或编译都过不了——适配前先修构建。` }
  }
}

function runTypecheck(pluginRoot, pkg, stages) {
  const scriptName = pkg.scripts?.typecheck ? 'typecheck' : pkg.scripts?.check ? 'check' : null
  if (!scriptName) { stages.typecheck = { status: TYPECHECK_STATUS.SKIPPED, reason: '未声明 typecheck 或 check script' }; return }
  if (scriptRequiresTsconfig(pkg.scripts[scriptName], pkg.scripts) && !fs.existsSync(path.join(pluginRoot, 'tsconfig.json'))) {
    stages.typecheck = {
      status: TYPECHECK_STATUS.SKIPPED, script: scriptName, durationMs: 0,
      reason: '目标不含 tsconfig.json，源码级构建验证不适用（安装副本常见：files 白名单不含 tsconfig）',
      hint: '这条不是构建失败。要验构建请指向插件源码仓（含 tsconfig 的那份），或把 tsconfig 加进 package.json 的 files。',
    }
    return
  }
  stages.typecheck = runNpmScript(pluginRoot, scriptName)
}

const VERIFY_RUNTIME_EXIT = { 1: REAL_SMOKE_STATUS.FAIL, 2: REAL_SMOKE_STATUS.INCONCLUSIVE, 3: REAL_SMOKE_STATUS.SKIPPED }
function realSmokeEnvGap(tail) {
  const t = String(tail || '')
  if (/missing-tools:dsh/i.test(t)) return 'verify-runtime 找不到 dsh 可执行文件——把 dsh 的 bin 目录加进 PATH 后重跑'
  const m = t.match(/missing-tools:([^\s]+)/i)
  if (m) return `verify-runtime 缺少工具链：${m[1]}——补齐后重跑`
  return /enoent/i.test(t) ? 'verify-runtime 的子进程因 ENOENT 失败——检查 PATH 是否包含 dsh 与 node' : null
}

function runRealSmoke(pluginRoot) {
  if (process.platform === 'win32') return { skipped: true, reason: 'verify-runtime 声明 POSIX-only，Windows 跳过' }
  const script = process.env.PFA_VERIFY_RUNTIME || [path.resolve(TOOL_DIR, '../../dsh-plugin-upgrade-skill/skills/plugin-upgrade/scripts/verify-runtime.mjs')].find((c) => fs.existsSync(c))
  if (!script) return { skipped: true, reason: '未找到 verify-runtime.mjs——装原仓库 plugin-upgrade（dsh-plugin-upgrade-skill），或用 PFA_VERIFY_RUNTIME 指定路径' }
  const started = Date.now()
  try {
    const out = execFileSync(process.execPath, [script, pluginRoot], { encoding: 'utf8', shell: SPAWN_SHELL, maxBuffer: 32 * 1024 * 1024, timeout: 420_000 })
    return { status: REAL_SMOKE_STATUS.OK, script: path.relative(TOOL_DIR, script), durationMs: Date.now() - started, tail: out.split('\n').slice(-5).join('\n').trim() }
  } catch (err) {
    if (err.status === 143) {
      return { status: REAL_SMOKE_STATUS.OK, exitCode: 143, script: path.relative(TOOL_DIR, script), durationMs: Date.now() - started, tail: String(err.stdout || '').split('\n').slice(-5).join('\n').trim(), note: '包装进程由 SIGTERM (exit 143) 正常终止，判定为停机通过' }
    }
    const label = VERIFY_RUNTIME_EXIT[err.status] ?? STAGE_STATUS.ERROR
    return {
      status: label, exitCode: err.status ?? null, timedOut: Boolean(err.timedOut), script: path.relative(TOOL_DIR, script),
      durationMs: Date.now() - started, tail: String(err.stdout || err.message || '').split('\n').slice(-12).join('\n'),
      hint: label === REAL_SMOKE_STATUS.FAIL ? '真冷启动失败——tail 是 verify-runtime 的归因输出（四类归因以它为准）' : label === REAL_SMOKE_STATUS.INCONCLUSIVE ? (realSmokeEnvGap(err.stdout) ?? '真冷启动不定论（exit 2）——看 tail 判断') : null,
    }
  }
}

function buildCoverage(scanResult, from, to, reason = null) {
  if (!scanResult) return { from, to, coveredUpTo: null, complete: false, ...(reason ? { reason } : {}) }
  const upto = (scanResult.guideVersionsAvailable ?? []).filter((v) => compareVersions(v, to) <= 0).sort(compareVersions).pop() ?? null
  return { from, to, coveredUpTo: upto ? String(upto).replace(/^v/, '') : null, complete: Boolean(upto && compareVersions(upto, to) >= 0) }
}

async function runSinglePlugin(pluginDir, shared = {}) {
  const startedAt = Date.now(), stages = {}
  const pluginPkg = readPackageJsonStrict(pluginDir)

  // 1. 环境（批处理模式下共享宿主侧探测结果，仅单插件独立执行完整 probeEnvironment）
  const env = shared.baseEnv ? shared.baseEnv : probeEnvironment(pluginDir)
  stages.env = {
    status: STAGE_STATUS.OK, globalDsh: env.globalDsh, desktopApp: env.desktopApp, profiles: env.profiles,
    overlayFindings: env.overlayFindings?.length ?? 0, sharedFarmBroken: env.sharedFarmFindings?.brokenCount ?? 0,
    sharedFarmHostBacked: env.sharedFarmFindings?.hostBackedBroken ?? 0, runningProcesses: env.runningProcesses?.length ?? 0,
    activation: env.activation?.verdict ?? null, ghostHost: env.ghostHost ?? null, falseGreen: env.falseGreen ?? null,
  }
  const selectedProfile = valueOf('profile')
  const isDesktopProfile = Boolean(selectedProfile && /^(?:desktop|app)(?:$|[-_])/i.test(selectedProfile))
  const hostVersion = isDesktopProfile && env.desktopApp?.hostVersion ? env.desktopApp.hostVersion : (env.globalDsh?.version ?? null)
  const hostSource = isDesktopProfile && env.desktopApp?.hostVersion ? 'desktop-app' : 'global-npm'
  if (selectedProfile) { stages.env.selectedProfile = selectedProfile; stages.env.hostSource = hostSource }
  if (env.desktopApp?.mismatch) stages.env.desktopMismatch = env.desktopApp.mismatch
  if ((env.overlayFindings?.length ?? 0) > 0) stages.env.warning = '覆盖层有旧包残留，先跑 env-heal 再谈适配（issue #263 类事故）。'
  else if ((env.sharedFarmFindings?.brokenCount ?? 0) > 0) stages.env.warning = `共享 node_modules 农场有 ${env.sharedFarmFindings.brokenCount} 条悬空软链（指向宿主 ${env.sharedFarmFindings.hostBackedBroken}），消费它们的插件会装载失败；env-heal 不覆盖这一层，需手工清。`

  // 账本直通（三元版本一致且源码无修改）
  const pluginName = pluginPkg?.name ?? null
  const lastRun = pluginName ? getLatestSuccessfulRun(pluginName) : null
  const isCustomRun = Boolean(valueOf('from') || valueOf('target') || selectedProfile || flag('real-smoke') || flag('run-tests') || flag('force') || flag('strict') || flag('fix'))
  if (lastRun && !isCustomRun && hostVersion && pluginPkg?.version) {
    const isHostSame = lastRun.hostVersion === hostVersion
    const canFastPass = isHostSame && lastRun.pluginVersion === pluginPkg.version && Boolean(lastRun.toolVersion) && lastRun.toolVersion === currentToolVersion
      && isPluginUnmodifiedSince(pluginDir, lastRun.time) && lastRun.auditScore != null && lastRun.findings != null
    if (canFastPass) {
      const fastNotice = `[账本直通] 插件 ${pluginName}@${pluginPkg.version} 在宿主 ${hostVersion} 下已于 ${lastRun.time} 验证通过（体检 ${lastRun.auditScore ?? 100}分，无 critical/high；--force 可重跑）。`
      if (!shared.batch) process.stderr.write(`\n${fastNotice}\n\n`)
      if (!flag('no-log')) {
        writeRunLog({
          time: new Date().toISOString(), plugin: { name: pluginName, version: pluginPkg.version, dir: pluginDir },
          tool: { version: currentToolVersion }, host: { version: hostVersion },
          window: lastRun.window || { local: hostVersion, target: hostVersion },
          phases: lastRun.phases || { scan: STAGE_STATUS.OK, smoke: SMOKE_STATUS.OK, typecheck: TYPECHECK_STATUS.SKIPPED, realSmoke: null },
          fastPass: true, findings: lastRun.findings ?? 0, criticalOrHigh: lastRun.criticalOrHigh ?? 0, auditScore: lastRun.auditScore,
          smoke: lastRun.smoke ?? (lastRun.phases?.smoke === SMOKE_STATUS.OK ? true : null), durationMs: Date.now() - startedAt,
        }, { toolDir: TOOL_DIR })
      }
      const output = {
        success: true, plugin: `${pluginName}@${pluginPkg.version}`, host: hostVersion,
        window: `${lastRun.window?.local ?? hostVersion} → ${lastRun.window?.target ?? hostVersion}`,
        overallScore: lastRun.auditScore ?? null, priorityCounts: { P0: 0, P1: 0, P2: 0, P3: 0 },
        smoke: { success: true, skipped: 'fast-pass' }, typecheck: TYPECHECK_STATUS.SKIPPED, blockers: [], verdict: 'PASS', fastPass: true,
      }
      return { exitFail: false, output, verdictLines: [fastNotice], fastPass: true }
    } else if (!isHostSame) {
      process.stderr.write(`\n[版本跃迁] 检测到宿主从 ${lastRun.hostVersion} 变更为 ${hostVersion}，启动靶向差分分析...\n`)
    }
  }

  // 2. 定版本
  const offline = flag('offline'), explicitTarget = valueOf('target'), checkUpstream = flag('check-upstream')
  let versionResult = null, officialTarget = hostVersion, pluginUpstream = null
  if (explicitTarget) {
    officialTarget = explicitTarget
    stages.version = { status: STAGE_STATUS.OK, resolution: { target: explicitTarget, source: 'explicit-flag' } }
    versionResult = { resolution: stages.version.resolution }
  } else if (checkUpstream && hostVersion && !offline) {
    const s = Date.now()
    try {
      const [syncRes, upstreamRes] = await Promise.all([
        runGuideSync(hostVersion, { clone: false, branchSnapshot: true }),
        checkPrBaselineAsync(pluginDir, { offline: false, checkNpm: true, allowDirtyOnHead: true }),
      ])
      versionResult = syncRes; pluginUpstream = upstreamRes
      stages.version = { status: STAGE_STATUS.OK, durationMs: Date.now() - s, output: syncRes }
      officialTarget = syncRes?.resolution?.target ?? hostVersion
    } catch (err) {
      stages.version = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 500) }
    }
  } else {
    stages.version = { status: STAGE_STATUS.OK, resolution: { target: hostVersion, source: 'local-host', reason: '以本机已安装宿主为准（0 外部网络请求）' } }
    versionResult = { resolution: stages.version.resolution }
  }
  if (checkUpstream && !offline && !pluginUpstream) {
    try { pluginUpstream = await checkPrBaselineAsync(pluginDir, { offline: false, checkNpm: true, allowDirtyOnHead: true }) } catch {}
  }

  const windowInfo = computeWindow({ peers: pluginPkg.peerDependencies || {}, compatibility: pluginPkg.dsh?.compatibility || null, engines: pluginPkg.engines || null, hostVersion, from: valueOf('from'), target: explicitTarget || hostVersion || officialTarget })
  const { local: windowLocal, target: windowTarget } = windowInfo

  // 3. 指南（批处理同窗口复用 guideCache）
  let guideRoot = null
  if (offline) stages.guides = { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
  else if (windowLocal && windowTarget) {
    const gKey = `${windowLocal}->${windowTarget}:${!flag('no-clone')}`
    if (shared.guideCache?.has(gKey)) {
      const cached = shared.guideCache.get(gKey)
      stages.guides = cached.stage; guideRoot = cached.guideRoot
    } else {
      const s = Date.now()
      try {
        const cloned = await runGuideSync(windowLocal, { clone: !flag('no-clone'), targetVersion: windowTarget, branchSnapshot: true })
        stages.guides = { status: STAGE_STATUS.OK, durationMs: Date.now() - s, output: cloned }
        guideRoot = cloned?.guides?.root ?? null
        shared.guideCache?.set(gKey, { stage: stages.guides, guideRoot })
      } catch (err) { stages.guides = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 500) } }
    }
  }

  // 3.5 宿主签名差分（指南未覆盖目标版或 --check-upstream 时自动从 npm 补齐基线签名）
  if (offline) stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
  else if (windowLocal && windowTarget && env.globalDsh?.location) {
    try {
      const cachedCur = shared.curSig || (hostVersion ? loadCachedSignature(hostVersion) : null)
      const curSig = cachedCur || extractHostSignature(env.globalDsh.location)
      if (!cachedCur) saveCachedSignature(curSig.version, curSig)
      shared.curSig = curSig
      if (windowLocal === curSig.version) stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: `窗口起点与当前宿主同为 v${curSig.version}，无可差分区间` }
      else {
        let baseSig = loadCachedSignature(windowLocal)
        const guidesCoverTarget = Boolean(guideRoot && listGuideVersions(guideRoot).some((v) => compareVersions(v, windowTarget) >= 0))
        if (!baseSig && (checkUpstream || !guidesCoverTarget)) {
          try { baseSig = (await fetchVersionSignatureFromNpm(windowLocal))?.signature ?? null } catch {}
        }
        if (!baseSig) stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: `基线 v${windowLocal} 签名未缓存；本次已留存 v${curSig.version} 签名` }
        else {
          const diff = diffTypeSignatures(baseSig, curSig)
          let synth = null
          if (diff.changes.length) { const guides = synthesizeGuidesFromDiff(diff); synth = { written: guides.length, file: writeSynthesizedGuides(windowLocal, guides) } }
          stages.typesDiff = { status: STAGE_STATUS.OK, base: windowLocal, target: curSig.version, breakingCount: diff.breakingCount, changeCount: diff.changes.length, synth }
        }
      }
    } catch (err) { stages.typesDiff = { status: STAGE_STATUS.ERROR, error: String(err?.message || err).slice(0, 300) } }
  } else stages.typesDiff = { status: STAGE_STATUS.SKIPPED, reason: '未检测到宿主安装位置或窗口缺失' }

  // 单遍快照：一次读盘、惰性词法缓存，供 scan / audit / fix 共用
  const snapshot = createPluginSnapshot(pluginDir)

  // 4. 扫描
  let scanResult = null
  if (guideRoot && windowLocal && windowTarget) {
    const s = Date.now()
    try {
      scanResult = scanPluginFromGuideRoot(pluginDir, guideRoot, { localVersion: windowLocal, targetVersion: windowTarget, synthesizedDir: synthesizedGuidesDir(), hostInfo: env.globalDsh ?? null, snapshot })
      const counts = criticalHighCounts(scanResult.findings)
      scanResult.criticalOrHigh = counts.unique
      scanResult.criticalOrHighEntries = counts.entries
      stages.scan = { status: STAGE_STATUS.OK, durationMs: Date.now() - s, output: scanResult }
    } catch (err) { stages.scan = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 500) } }
  }

  // 5. 体检
  let auditReport = null
  try {
    auditReport = auditPlugin(pluginDir, { scanResult, targetVersion: windowTarget, hostInfo: env.globalDsh ?? null, capabilities: windowTarget === env.globalDsh?.version ? env.hostCapabilities : null, snapshot })
    stages.audit = { status: STAGE_STATUS.OK, scores: auditReport.scores, overallScore: auditReport.overallScore, findings: auditReport.findings.length }
  } catch (err) { stages.audit = { status: STAGE_STATUS.ERROR, error: err.message?.slice(0, 500) } }

  // 5.5 可选确定性自动修补（--fix 默认 dry-run，--fix --apply 先备份再落盘）
  let fixReport = null
  if (flag('fix')) {
    const plan = planCodemods(pluginDir, {
      files: snapshot.entries.filter((e) => !e.bundled).map((e) => ({ file: e.normRel, source: e.source })),
      pkg: pluginPkg,
    })
    const applied = flag('apply') && plan.hasChanges ? applyCodemodPlan(pluginDir, plan) : null
    fixReport = {
      mode: applied ? 'applied' : 'dry-run',
      hasChanges: plan.hasChanges,
      transforms: plan.transforms.length,
      moves: plan.moves.length,
      files: Object.keys(plan.files),
      ...(applied ? { backupRel: applied.backupRel, writtenFiles: applied.writtenFiles } : {}),
    }
  }

  // 6. 冒烟（进程内直调 runQuickSmoke，省去子进程冷启动）
  let smokeResult = null
  const buildCheck = checkBuild(pluginDir)
  if (!buildCheck.ok) {
    stages.smoke = { status: SMOKE_STATUS.ERROR, stage: 'entry_resolution', error: buildCheck.entryRel ? `未找到构建入口产物: ${buildCheck.entryRel}。请先执行构建 (如 pnpm run build 或 npm run build)。` : buildCheck.reason }
  } else if (!flag('no-smoke')) {
    const s = Date.now()
    try {
      smokeResult = await runQuickSmoke(pluginDir)
      stages.smoke = { status: smokeResult.success ? STAGE_STATUS.OK : STAGE_STATUS.ERROR, durationMs: Date.now() - s, output: smokeResult, ...(smokeResult.success ? {} : { stage: smokeResult.stage, error: smokeResult.error }) }
    } catch (err) {
      stages.smoke = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 1000) }
    }
  }

  // 7. typecheck / tests / real-smoke
  if (!flag('no-typecheck')) runTypecheck(pluginDir, pluginPkg, stages)
  if (flag('run-tests')) stages.tests = pluginPkg.scripts?.test ? runNpmScript(pluginDir, 'test', { timeout: 120_000 }) : { status: TYPECHECK_STATUS.SKIPPED, reason: '未声明 test script' }
  const realSmoke = flag('real-smoke') ? runRealSmoke(pluginDir) : null

  const guideError = stages.guides?.error || stages.guides?.output?.guides?.error || null
  const skipReason = guideError ? `指南拉取失败: ${String(guideError).slice(0, 200)}`
    : stages.scan?.error ? `扫描执行失败: ${String(stages.scan.error).slice(0, 200)}`
    : stages.guides?.status === STAGE_STATUS.SKIPPED && stages.guides?.reason ? `本轮跳过取指南（${stages.guides.reason}）`
    : windowLocal && windowTarget ? '无指南根或无窗口' : '扫描窗口缺失（本机宿主版本或目标版本未定）'
  const coverage = buildCoverage(scanResult, windowLocal, windowTarget, scanResult ? null : skipReason)

  const cuaPlan = (flag('cua-plan') && pluginPkg?.dsh?.client) ? {
    target: 'DeepSeek Harness',
    profile: selectedProfile || 'desktop',
    cuaReadiness: env.cua?.verdict || 'unknown',
    mcp: { command: env.cua?.mcpCommand || 'dsh --profile cua-mcp', env: { DSH_CUA_CONSENT: 'elicit' } },
    checks: ['确认插件在侧栏/插件列表已加载无报错', '验证客户端槽位与设置页正常渲染', '核对控制台无未捕获异常'],
  } : null

  const report = {
    time: new Date().toISOString(), plugin: { name: pluginPkg.name, version: pluginPkg.version, dir: pluginDir }, tool: { version: toolVersion },
    host: { version: hostVersion, ...(selectedProfile ? { profile: selectedProfile, source: hostSource } : {}), officialTarget, versionVerdict: versionResult?.resolution?.verdict ?? null, versionReason: versionResult?.resolution?.reason ?? null },
    window: { local: windowLocal, target: windowTarget, source: windowInfo.source, fallback: windowInfo.fallback },
    env: stages.env, version: versionResult?.resolution ?? null, guides: stages.guides?.output?.guides ?? null,
    ...(pluginUpstream ? { pluginUpstream } : {}), typesDiff: stages.typesDiff ?? null,
    scan: scanResult
      ? { findingCount: scanResult.findingCount, bySeverity: scanResult.bySeverity, criticalOrHigh: scanResult.criticalOrHigh, criticalOrHighEntries: scanResult.criticalOrHighEntries, hostVerification: scanResult.hostVerification, guidesConsidered: scanResult.guidesConsidered, docGapCount: scanResult.docGapCount ?? 0, docGapSymbols: scanResult.docGapSymbols ?? [], coverage, findings: scanResult.findings }
      : { findingCount: null, skipped: true, reason: skipReason, coverage, error: Boolean(stages.guides?.error || stages.scan?.error) },
    audit: auditReport ? { scores: auditReport.scores, overallScore: auditReport.overallScore, priorityCounts: auditReport.priorityCounts, findings: auditReport.findings, versionAdvice: auditReport.versionAdvice ?? null, peerPatch: auditReport.peerPatch ?? null, compatPatch: auditReport.compatPatch ?? null } : null,
    ...(fixReport ? { fix: fixReport } : {}),
    ...(cuaPlan ? { cuaVerifyPlan: cuaPlan } : {}),
    smoke: projectSmokeReport(smokeResult, stages.smoke),
    typecheck: stages.typecheck ?? { skipped: true },
    ...(stages.tests ? { tests: stages.tests } : {}), realSmoke, durationMs: Date.now() - startedAt,
  }

  const criticalOrHigh = report.scan?.criticalOrHigh ?? 0
  const criticalOrHighEntries = report.scan?.criticalOrHighEntries ?? criticalOrHigh
  const verdictLines = [`插件 ${pluginPkg.name}@${pluginPkg.version} × 宿主 ${hostVersion ?? '未知'}${selectedProfile ? ` [profile:${selectedProfile}]` : ''}（窗口 ${windowLocal} → ${windowTarget}）`]
  if (report.env?.desktopMismatch && !selectedProfile) verdictLines.push(`⚠ ${report.env.desktopMismatch}`)
  if (report.env?.ghostHost?.verdict === GHOST_HOST_VERDICT.STALE) verdictLines.push(`⚠ 幽灵宿主：${report.env.ghostHost.reason}`)
  if (pluginUpstream?.upstreamUpdated) verdictLines.push(`⚠ 插件上游已有更新（${pluginUpstream.status}）：${pluginUpstream.reason}`)
  if ((report.env?.falseGreen?.count ?? 0) > 0) verdictLines.push(`⚠ tsconfig 假绿 ${report.env.falseGreen.count} 处`)
  if (report.window.fallback) verdictLines.push(`⚠ 扫描窗口倒挂（${report.window.fallback.rejectedFrom} > ${windowTarget}），已回退宿主版本`)
  if (report.host.versionVerdict === VERSION_VERDICT.UPGRADE_AVAILABLE) verdictLines.push(`宿主可升级: 官方 ${officialTarget}（当前 ${hostVersion}）`)
  if (report.guides?.frozen) verdictLines.push('⚠ 本轮指南来自发版 tag 冻结快照')
  const emptyCorridor = windowLocal && windowTarget && compareVersions(windowLocal, windowTarget) === 0
  if (report.scan?.skipped) verdictLines.push(`⚠ 本轮没有扫描代码（${String(report.scan.reason).slice(0, 160)}）——退出码 0 不代表干净`)
  else if (coverage && !coverage.complete) verdictLines.push(`⚠ 官方指南只覆盖到 ${coverage.coveredUpTo || '无'}，不能当查干净`)
  else if (report.scan?.guidesConsidered === 0 && !emptyCorridor) verdictLines.push('⚠ 本轮指南覆盖 0 条变更，不等于查干净')
  if (criticalOrHigh > 0) verdictLines.push(`⚠ critical/high 命中 ${criticalOrHigh} 个位置${criticalOrHighEntries > criticalOrHigh ? `（指南级 ${criticalOrHighEntries} 条）` : ''}`)
  else if (report.scan?.findingCount != null) verdictLines.push(`扫描命中 ${report.scan.findingCount} 处（无 critical/high）`)
  if ((report.scan?.docGapCount ?? 0) > 0) verdictLines.push(`⚠ 其中 ${report.scan.docGapCount} 处为包面差分 doc-gap（${(report.scan.docGapSymbols || []).join('、')}）`)
  if (report.audit) verdictLines.push(`体检 ${report.audit.overallScore}/100（性能 ${report.audit.scores.performance}/弹性 ${report.audit.scores.resilience}/预算 ${report.audit.scores.contextBudget}/生命周期 ${report.audit.scores.lifecycle}）`)
  if (fixReport) verdictLines.push(`自动修补（${fixReport.mode}）：代码变换 ${fixReport.transforms} 处、peer 迁移 ${fixReport.moves} 处${fixReport.backupRel ? `（已备份至 ${fixReport.backupRel}）` : ''}`)
  if (report.smoke?.status === SMOKE_STATUS.ERROR || report.smoke?.success === false) verdictLines.push(`⚠ 冒烟阻断（${report.smoke.stage || 'runtime_execution'}）——${String(report.smoke.error || '').split('\n')[0]}`)
  else if (report.smoke?.success != null) verdictLines.push(`冒烟通过（${report.smoke.registeredToolsCount} 工具，${report.smoke.durationMs}ms）`)
  if (report.typecheck?.status === TYPECHECK_STATUS.FAIL) verdictLines.push(`${report.typecheck.script || 'typecheck'} 红`)
  else if (report.typecheck?.status === TYPECHECK_STATUS.OK) verdictLines.push(`${report.typecheck.script || 'typecheck'} 通过`)
  if (realSmoke?.status === REAL_SMOKE_STATUS.FAIL) verdictLines.push('⚠ 真冷启动失败')

  if (!flag('no-log')) { const logged = writeRunLog(report, { toolDir: TOOL_DIR }); if (logged) verdictLines.push(`日志: ${logged.file}`) }

  const scanUnknown = Boolean(report.scan?.skipped) || report.scan?.coverage?.complete === false
  const strictFail = flag('strict') && scanUnknown
  const exitFail = criticalOrHigh > 0 || isFailureStatus(report.typecheck?.status) || isFailureStatus(report.tests?.status) || realSmoke?.status === REAL_SMOKE_STATUS.FAIL || strictFail

  let output = report
  if (flag('compact')) {
    const scanBlockers = (report.scan?.findings || [])
      .filter((f) => ['critical', 'high'].includes(String(f.severity || '').toLowerCase()))
      .map((f) => ({ source: 'scan', severity: f.severity, symbol: f.symbol, file: f.file, line: f.line, message: f.message || f.detail }))
    const auditBlockers = (report.audit?.findings || [])
      .filter((f) => f.priority === 'P0' || f.priority === 'P1')
      .map((f) => ({ source: 'audit', priority: f.priority, dimension: f.dimension, file: f.file, title: f.title }))
    const seenBlockers = new Set()
    const blockers = [...scanBlockers, ...auditBlockers].filter((b) => {
      const key = b.source === 'scan' ? `${b.file ?? ''}\0${b.line ?? ''}\0${b.symbol ?? ''}` : `${b.file ?? ''}\0${b.title ?? ''}`
      if (seenBlockers.has(key)) return false
      seenBlockers.add(key)
      return true
    })
    output = {
      success: !exitFail, plugin: `${pluginPkg.name}@${pluginPkg.version}`, host: hostVersion ?? '未知', window: `${windowLocal} → ${windowTarget}`,
      overallScore: report.audit?.overallScore ?? null, priorityCounts: report.audit?.priorityCounts ?? { P0: 0, P1: 0, P2: 0, P3: 0 },
      smoke: report.smoke?.success != null ? { success: report.smoke.success, stage: report.smoke.stage, durationMs: report.smoke.durationMs } : { skipped: true },
      typecheck: report.typecheck?.status ?? TYPECHECK_STATUS.SKIPPED, realSmoke: realSmoke ? { status: realSmoke.status } : undefined,
      ...(fixReport ? { fix: fixReport } : {}),
      ...(cuaPlan ? { cuaVerifyPlan: cuaPlan } : {}),
      blockers, verdict: exitFail ? 'FAIL' : 'PASS',
    }
  }
  return { exitFail, output, verdictLines, fastPass: false }
}

if (targetDirs.length === 1) {
  const res = await runSinglePlugin(targetDirs[0])
  printJson(res.output)
  if (!res.fastPass) {
    process.stderr.write(`\n${res.verdictLines.join('\n')}\n`)
    if (res.exitFail) process.stderr.write('\n下一步: 按报告中的 findings / tail 逐项修复后重跑本命令；装了没生效跑 run-log doctor，宿主起不来跑 log-doctor\n')
  }
  process.exit(res.exitFail ? 2 : 0)
} else {
  const batchStarted = Date.now()
  const shared = { batch: true, baseEnv: probeEnvironment(targetDirs[0], { skipActivation: true, skipTsconfig: true }), guideCache: new Map(), curSig: null }
  const batchRes = await Promise.all(targetDirs.map((dir) => runSinglePlugin(dir, shared)))
  const results = batchRes.map((r) => r.output)
  const failed = batchRes.filter((r) => r.exitFail).length
  for (const res of batchRes) process.stderr.write(`${res.exitFail ? '[FAIL]' : '[PASS]'} ${res.verdictLines[0]}\n`)
  const summary = { batch: true, count: results.length, passed: results.length - failed, failed, durationMs: Date.now() - batchStarted, results }
  printJson(summary)
  process.stderr.write(`\n[批处理完成] 共 ${summary.count} 个插件：${summary.passed} 通过，${summary.failed} 阻断，总耗时 ${summary.durationMs}ms\n`)
  process.exit(failed > 0 ? 2 : 0)
}
