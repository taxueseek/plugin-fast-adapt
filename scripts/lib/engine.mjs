// lib/engine.mjs —— 共享编排内核（方案一）。
//
// 事实层（环境/窗口/指南/类型差分/插件快照）→ 规则层（扫描/体检）→ 动作层（fixPlan）
// → 呈现层（报告/紧凑输出/判定行）只在这里编排一次。run.mjs、fleet-sweep.mjs、
// write-gate.mjs、lib/index.js 只做参数映射与各自的输出，避免四套编排各自漂移。
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { computeWindow, compareVersions, criticalHighCounts, resolveEntryFile, pickExistingEntry } from './scanner.mjs'
import { probeEnvironment, deriveTargetEnvironment } from '../env-doctor.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { runGuideSync, syncGuides, syncBranchSnapshot } from '../guide-sync.mjs'
import { scanPluginFromGuideRoot } from '../code-scan.mjs'
import { runQuickSmoke, SLOW_IMPORT_MS, SLOW_APPLY_MS } from '../quick-smoke.mjs'
import { findGlobalDsh } from './host-discovery.mjs'
import { probeDesktopApp } from './desktop-app.mjs'
import { checkPrBaselineAsync } from './pr-gate.mjs'
import { writeRunLog, getLatestSuccessfulRun, isPluginUnmodifiedSince } from './runlog.mjs'
import { readPackageJsonStrict, probePackageJson } from './package-json.mjs'
import { STAGE_STATUS, TYPECHECK_STATUS, SMOKE_STATUS, REAL_SMOKE_STATUS, GHOST_HOST_VERDICT, VERSION_VERDICT, BUILD_STATUS, PKG_PROBE_STATUS, projectSmokeReport, isFailureStatus } from './run-states.mjs'
import { extractHostSignature, saveCachedSignature, loadCachedSignature, diffTypeSignatures, synthesizeGuidesFromDiff, writeSynthesizedGuides, synthesizedGuidesDir, fetchVersionSignatureFromNpm } from './types-diff.mjs'
import { listGuideVersions } from './guide-parser.mjs'
import { createPluginSnapshot } from './plugin-snapshot.mjs'
import { planCodemods, applyCodemodPlan } from './codemod.mjs'

const SPAWN_SHELL = process.platform === 'win32'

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

export function scriptRequiresTsconfig(cmd, all = {}, depth = 0) {
  if (!cmd || typeof cmd !== 'string' || depth > 3) return false
  if (/\b(?:tsc|tsgo|vue-tsc|tsrs)\b|tsconfig/i.test(cmd)) return true
  const sub = cmd.match(/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/)?.[1]
  return Boolean(sub && typeof all?.[sub] === 'string' && scriptRequiresTsconfig(all[sub], all, depth + 1))
}

// 异步版 npm 脚本执行：与同步版同契约（同状态词表、同 tail 截取、同工具链缺失判定），
// 只是等子进程期间不冻结事件循环——批处理 Promise.all 才能真并行（原 runTypecheck/runRealSmoke
// 是 execFileSync，批处理名义并行实际串行等子进程）。同步版保留供既有调用方，不新增同步调用。
export function runNpmScriptAsync(pluginRoot, scriptName, { timeout } = {}) {
  const runner = fs.existsSync(path.join(pluginRoot, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
  const started = Date.now()
  const args = scriptName === 'test' ? ['test'] : ['run', scriptName]
  return new Promise((resolve) => {
    const child = spawn(runner, args, { cwd: pluginRoot, shell: SPAWN_SHELL, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', errOut = '', done = false
    const finish = (res) => { if (!done) { done = true; resolve(res) } }
    const timer = timeout ? setTimeout(() => { try { child.kill('SIGKILL') } catch {} finish({ status: TYPECHECK_STATUS.FAIL, script: scriptName, runner, durationMs: Date.now() - started, tail: (out + errOut).split('\n').slice(-12).join('\n'), hint: `${scriptName} 超过 ${timeout}ms 未返回，已终止——多半是卡在监听或等待输入。`, timedOut: true }) }, timeout) : null
    child.stdout.on('data', (c) => { out += c; if (out.length > 32 * 1024 * 1024) out = out.slice(-8 * 1024 * 1024) })
    child.stderr.on('data', (c) => { errOut += c; if (errOut.length > 32 * 1024 * 1024) errOut = errOut.slice(-8 * 1024 * 1024) })
    child.on('error', (err) => {
      if (timer) clearTimeout(timer)
      const tail = String(out || errOut || err.message || '').split('\n').slice(-12).join('\n')
      if (toolchainMissing(runner, err)) finish({ status: TYPECHECK_STATUS.SKIPPED, script: scriptName, runner, durationMs: Date.now() - started, tail, reason: `${runner} 不在 PATH，${scriptName} 无法执行`, hint: `本机找不到 ${runner} 可执行文件——这是环境缺件，不是插件构建失败。把 ${runner} 的 bin 目录加进 PATH（或改用 npm：删掉 pnpm-lock.yaml 后重跑）再验构建。` })
      else finish({ status: TYPECHECK_STATUS.FAIL, script: scriptName, runner, durationMs: Date.now() - started, tail, hint: `${scriptName} 红说明插件当前连语法或编译都过不了——适配前先修构建。` })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      if (done) return
      const combined = out || errOut
      if (code === 0) finish({ status: TYPECHECK_STATUS.OK, script: scriptName, runner, durationMs: Date.now() - started, tail: out.split('\n').slice(-8).join('\n') })
      // Windows 上 spawn 走 shell:true，找不到 runner 时不出 error 事件，而是 close 非零（cmd 9009）：
      // 这一支也按「工具链缺失 → skipped」判，与同步版和 POSIX 的 error 分支同契约（2026-12-19 Windows CI 实录）
      else if (toolchainMissing(runner)) finish({ status: TYPECHECK_STATUS.SKIPPED, script: scriptName, runner, durationMs: Date.now() - started, tail: String(combined || '').split('\n').slice(-12).join('\n'), reason: `${runner} 不在 PATH，${scriptName} 无法执行`, hint: `本机找不到 ${runner} 可执行文件——这是环境缺件，不是插件构建失败。把 ${runner} 的 bin 目录加进 PATH（或改用 npm：删掉 pnpm-lock.yaml 后重跑）再验构建。` })
      else finish({ status: TYPECHECK_STATUS.FAIL, script: scriptName, runner, durationMs: Date.now() - started, tail: String(combined || '').split('\n').slice(-12).join('\n'), hint: `${scriptName} 红说明插件当前连语法或编译都过不了——适配前先修构建。` })
    })
  })
}

export function runNpmScript(pluginRoot, scriptName, { timeout } = {}) {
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

export async function runTypecheck(pluginRoot, pkg, stages) {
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
  stages.typecheck = await runNpmScriptAsync(pluginRoot, scriptName)
}

const VERIFY_RUNTIME_EXIT = { 1: REAL_SMOKE_STATUS.FAIL, 2: REAL_SMOKE_STATUS.INCONCLUSIVE, 3: REAL_SMOKE_STATUS.SKIPPED }
function realSmokeEnvGap(tail) {
  const t = String(tail || '')
  if (/missing-tools:dsh/i.test(t)) return 'verify-runtime 找不到 dsh 可执行文件——把 dsh 的 bin 目录加进 PATH 后重跑'
  const m = t.match(/missing-tools:([^\s]+)/i)
  if (m) return `verify-runtime 缺少工具链：${m[1]}——补齐后重跑`
  return /enoent/i.test(t) ? 'verify-runtime 的子进程因 ENOENT 失败——检查 PATH 是否包含 dsh 与 node' : null
}

export function runRealSmoke(pluginRoot, { toolDir }) {
  const script = process.env.PFA_VERIFY_RUNTIME || [path.resolve(toolDir, '../../dsh-plugin-upgrade-skill/skills/plugin-upgrade/scripts/verify-runtime.mjs')].find((c) => fs.existsSync(c))
  if (process.platform === 'win32') return { skipped: true, reason: 'verify-runtime 声明 POSIX-only，Windows 跳过' }
  if (!script) return { skipped: true, reason: '未找到 verify-runtime.mjs——装原仓库 plugin-upgrade（dsh-plugin-upgrade-skill），或用 PFA_VERIFY_RUNTIME 指定路径' }
  const started = Date.now()
  try {
    const out = execFileSync(process.execPath, [script, pluginRoot], { encoding: 'utf8', shell: SPAWN_SHELL, maxBuffer: 32 * 1024 * 1024, timeout: 420_000 })
    return { status: REAL_SMOKE_STATUS.OK, script: path.relative(toolDir, script), durationMs: Date.now() - started, tail: out.split('\n').slice(-5).join('\n').trim() }
  } catch (err) {
    if (err.status === 143) {
      return { status: REAL_SMOKE_STATUS.OK, exitCode: 143, script: path.relative(toolDir, script), durationMs: Date.now() - started, tail: String(err.stdout || '').split('\n').slice(-5).join('\n').trim(), note: '包装进程由 SIGTERM (exit 143) 正常终止，判定为停机通过' }
    }
    const label = VERIFY_RUNTIME_EXIT[err.status] ?? STAGE_STATUS.ERROR
    return {
      status: label, exitCode: err.status ?? null, timedOut: Boolean(err.timedOut), script: path.relative(toolDir, script),
      durationMs: Date.now() - started, tail: String(err.stdout || err.stderr || err.message || '').split('\n').slice(-12).join('\n'),
      hint: label === REAL_SMOKE_STATUS.FAIL ? '真冷启动失败——tail 是 verify-runtime 的归因输出（四类归因以它为准）' : label === REAL_SMOKE_STATUS.INCONCLUSIVE ? (realSmokeEnvGap(err.stdout) ?? '真冷启动不定论（exit 2）——看 tail 判断') : null,
    }
  }
}

// 异步版真冷启动：与同步版同退出码契约（1 fail / 2 inconclusive / 3 skipped / 143 停机通过），
// 只是等子进程时不冻结事件循环，批处理可真并行。
export async function runRealSmokeAsync(pluginRoot, { toolDir }) {
  const script = process.env.PFA_VERIFY_RUNTIME || [path.resolve(toolDir, '../../dsh-plugin-upgrade-skill/skills/plugin-upgrade/scripts/verify-runtime.mjs')].find((c) => fs.existsSync(c))
  if (process.platform === 'win32') return { skipped: true, reason: 'verify-runtime 声明 POSIX-only，Windows 跳过' }
  if (!script) return { skipped: true, reason: '未找到 verify-runtime.mjs——装原仓库 plugin-upgrade（dsh-plugin-upgrade-skill），或用 PFA_VERIFY_RUNTIME 指定路径' }
  const started = Date.now(), relScript = path.relative(toolDir, script)
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, pluginRoot], { shell: SPAWN_SHELL, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', errOut = '', done = false
    const finish = (r) => { if (!done) { done = true; resolve(r) } }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} finish({ status: STAGE_STATUS.ERROR, timedOut: true, script: relScript, durationMs: Date.now() - started, tail: (out + errOut).split('\n').slice(-12).join('\n') }) }, 420_000)
    child.stdout.on('data', (c) => { out += c; if (out.length > 32 * 1024 * 1024) out = out.slice(-8 * 1024 * 1024) })
    child.stderr.on('data', (c) => { errOut += c; if (errOut.length > 32 * 1024 * 1024) errOut = errOut.slice(-8 * 1024 * 1024) })
    child.on('error', (err) => {
      clearTimeout(timer)
      finish({ status: STAGE_STATUS.ERROR, exitCode: null, timedOut: false, script: relScript, durationMs: Date.now() - started, tail: String(out || errOut || err.message || '').split('\n').slice(-12).join('\n') })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) return finish({ status: REAL_SMOKE_STATUS.OK, script: relScript, durationMs: Date.now() - started, tail: out.split('\n').slice(-5).join('\n').trim() })
      if (code === 143) return finish({ status: REAL_SMOKE_STATUS.OK, exitCode: 143, script: relScript, durationMs: Date.now() - started, tail: out.split('\n').slice(-5).join('\n').trim(), note: '包装进程由 SIGTERM (exit 143) 正常终止，判定为停机通过' })
      const label = VERIFY_RUNTIME_EXIT[code] ?? STAGE_STATUS.ERROR
      finish({
        status: label, exitCode: code ?? null, timedOut: false, script: relScript,
        durationMs: Date.now() - started, tail: String(out || errOut || '').split('\n').slice(-12).join('\n'),
        hint: label === REAL_SMOKE_STATUS.FAIL ? '真冷启动失败——tail 是 verify-runtime 的归因输出（四类归因以它为准）' : label === REAL_SMOKE_STATUS.INCONCLUSIVE ? (realSmokeEnvGap(out) ?? '真冷启动不定论（exit 2）——看 tail 判断') : null,
      })
    })
  })
}

export function checkBuild(pluginRoot) {
  const probe = probePackageJson(pluginRoot)
  if (probe.status === PKG_PROBE_STATUS.MISSING) return { ok: true, status: BUILD_STATUS.NOT_APPLICABLE }
  if (probe.status === PKG_PROBE_STATUS.CORRUPT) return { ok: false, status: BUILD_STATUS.CORRUPTED, reason: `package.json 解析失败${probe.bom ? '（文件带 UTF-8 BOM）' : ''}: ${probe.error}` }
  if (!fs.existsSync(path.join(pluginRoot, 'tsconfig.json')) && !fs.existsSync(path.join(pluginRoot, 'src'))) return { ok: true, status: BUILD_STATUS.OK }
  const entryRel = pickExistingEntry(pluginRoot, probe.pkg, resolveEntryFile(probe.pkg))
  return fs.existsSync(path.resolve(pluginRoot, entryRel))
    ? { ok: true, status: BUILD_STATUS.OK, entryRel }
    : { ok: false, status: BUILD_STATUS.UNBUILT, entryRel, reason: `产物缺失: ${entryRel}` }
}

function buildCoverage(scanResult, from, to, reason = null) {
  if (!scanResult) return { from, to, coveredUpTo: null, complete: false, ...(reason ? { reason } : {}) }
  const upto = (scanResult.guideVersionsAvailable ?? []).filter((v) => compareVersions(v, to) <= 0).sort(compareVersions).pop() ?? null
  return { from, to, coveredUpTo: upto ? String(upto).replace(/^v/, '') : null, complete: Boolean(upto && compareVersions(upto, to) >= 0) }
}

/** 条件 CUA 验收单：客户端插件（声明 dsh.client）自动附带，非客户端返回 null。 */
export function cuaVerifyPlanFor(pluginPkg, env, profile = null) {
  if (!pluginPkg?.dsh?.client) return null
  return {
    target: 'DeepSeek Harness',
    profile: profile || 'desktop',
    cuaReadiness: env?.cua?.verdict || 'unknown',
    mcp: env?.cua?.mcpCommand || 'dsh --profile cua-mcp',
    consentEnv: 'DSH_CUA_CONSENT=elicit',
    checks: ['确认插件在侧栏/插件列表已加载无报错', '验证客户端槽位与设置页正常渲染', '核对控制台无未捕获异常'],
  }
}

/** 确定性修补计划（默认 dry-run）：run / native batch / fleet 共用同一入口。 */
export function planFix(pluginDir, pluginPkg, snapshot, { apply = false, files = null } = {}) {
  if (!pluginPkg) return null
  const srcFiles = files || snapshot.entries.filter((e) => !e.bundled).map((e) => ({ file: e.normRel, source: e.source }))
  const plan = planCodemods(pluginDir, { files: srcFiles, pkg: pluginPkg })
  const applied = apply && plan.hasChanges ? applyCodemodPlan(pluginDir, plan) : null
  return {
    plan,
    report: {
      mode: applied ? 'applied' : 'dry-run',
      hasChanges: plan.hasChanges,
      transforms: plan.transforms.length,
      moves: plan.moves.length,
      files: Object.keys(plan.files),
      ...(applied ? { backupRel: applied.backupRel, writtenFiles: applied.writtenFiles } : {}),
    },
  }
}

/** 指南解析：本地 clone / 分支快照 / tag 缓存优先，显式目标版本不查 npm。
 *  过期分支快照走后台刷新（stale-while-revalidate）：本轮用旧快照扫描并标 stale，
 *  不用同步 git 拉取阻塞检查；无任何本地快照时仍同步拉取（首跑/冷缓存的正确性优先）。 */
export async function resolveGuidesForWindow({ windowLocal, windowTarget, offline, noClone, guideCache = null, backgroundRefresh = true }) {
  if (offline) return { stage: { status: STAGE_STATUS.SKIPPED, reason: '--offline' }, guideRoot: null }
  if (!windowLocal || !windowTarget) return { stage: undefined, guideRoot: null }
  const gKey = `${windowLocal}->${windowTarget}:${!noClone}`
  if (guideCache?.has(gKey)) {
    const cached = guideCache.get(gKey)
    return { stage: cached.stage, guideRoot: cached.guideRoot }
  }
  const s = Date.now()
  try {
    const cloned = await runGuideSync(windowLocal, { clone: !noClone, targetVersion: windowTarget, branchSnapshot: true, backgroundRefresh })
    const stage = { status: STAGE_STATUS.OK, durationMs: Date.now() - s, output: cloned }
    const guideRoot = cloned?.guides?.root ?? null
    guideCache?.set(gKey, { stage, guideRoot })
    return { stage, guideRoot }
  } catch (err) {
    return { stage: { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 500) }, guideRoot: null }
  }
}

/** 零网络本地指南定位（write-gate / 生成后体检用）：分支快照优先，再退 tag 缓存。 */
export function resolveLocalGuideRoot(harnessVersion) {
  const snap = syncBranchSnapshot({ allowRefresh: false })
  if (snap.root && snap.source !== 'unavailable') return { root: snap.root, source: snap.source, versions: snap.versions || [] }
  if (!harnessVersion) return { root: null, source: 'none', versions: [] }
  const cached = syncGuides(harnessVersion, { localClone: null })
  if (cached.root) return { root: cached.root, source: cached.source || 'host-cache', versions: cached.versions || [] }
  return { root: null, source: 'none', versions: [] }
}

/** 宿主签名差分（指南覆盖不到目标版本或 --check-upstream 时从 npm 补基线签名）。 */
export async function resolveTypesDiff({ offline, windowLocal, windowTarget, env, checkUpstream, guideRoot, shared = {} }) {
  if (offline) return { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
  if (!(windowLocal && windowTarget && env?.globalDsh?.location)) return { status: STAGE_STATUS.SKIPPED, reason: '未检测到宿主安装位置或窗口缺失' }
  try {
    const cachedCur = shared.curSig || (env.globalDsh?.version ? loadCachedSignature(env.globalDsh.version) : null)
    const curSig = cachedCur || extractHostSignature(env.globalDsh.location)
    if (!cachedCur) saveCachedSignature(curSig.version, curSig)
    shared.curSig = curSig
    if (windowLocal === curSig.version) return { status: STAGE_STATUS.SKIPPED, reason: `窗口起点与当前宿主同为 v${curSig.version}，无可差分区间` }
    let baseSig = loadCachedSignature(windowLocal)
    const guidesCoverTarget = Boolean(guideRoot && listGuideVersions(guideRoot).some((v) => compareVersions(v, windowTarget) >= 0))
    if (!baseSig && (checkUpstream || !guidesCoverTarget)) {
      try { baseSig = (await fetchVersionSignatureFromNpm(windowLocal))?.signature ?? null } catch {}
    }
    if (!baseSig) return { status: STAGE_STATUS.SKIPPED, reason: `基线 v${windowLocal} 签名未缓存；本次已留存 v${curSig.version} 签名` }
    const diff = diffTypeSignatures(baseSig, curSig)
    let synth = null
    if (diff.changes.length) { const guides = synthesizeGuidesFromDiff(diff); synth = { written: guides.length, file: writeSynthesizedGuides(windowLocal, guides) } }
    return { status: STAGE_STATUS.OK, base: windowLocal, target: curSig.version, breakingCount: diff.breakingCount, changeCount: diff.changes.length, synth }
  } catch (err) {
    return { status: STAGE_STATUS.ERROR, error: String(err?.message || err).slice(0, 300) }
  }
}

/**
 * 单插件分析内核：环境/版本/指南/签名差分/快照/扫描/体检/fixPlan/冒烟。
 * 不写运行日志、不决定退出码、不打印——那些属于调用方（呈现层）。
 */
export async function analyzePlugin(pluginDir, options = {}) {
  const {
    targetVersion = null, fromVersion = null, profile = null, offline = false, noClone = false, noSmoke = true,
    checkUpstream = false, fix = false, applyFix = false, guideRoot: explicitGuideRoot = null,
    env: envOverride = null, snapshot: snapshotOverride = null, shared = {}, skipTypesDiff = false,
    windowOverride = null, localGuidesOnly = false, scanAllGuides = false,
  } = options
  const startedAt = Date.now(), stages = {}
  const pluginDirAbs = path.resolve(pluginDir)
  const pluginPkg = readPackageJsonStrict(pluginDirAbs)
  const tEnv = Date.now()
  const env = envOverride || (shared.baseEnv ? deriveTargetEnvironment(shared.baseEnv, pluginDirAbs, { skipTsconfig: Boolean(shared.skipTsconfig) }) : probeEnvironment(pluginDirAbs))
  const envMs = Date.now() - tEnv
  stages.env = {
    status: STAGE_STATUS.OK, durationMs: envMs, globalDsh: env.globalDsh, desktopApp: env.desktopApp, profiles: env.profiles,
    overlayFindings: env.overlayFindings?.length ?? 0, sharedFarmBroken: env.sharedFarmFindings?.brokenCount ?? 0,
    sharedFarmHostBacked: env.sharedFarmFindings?.hostBackedBroken ?? 0, runningProcesses: env.runningProcesses?.length ?? 0,
    activation: env.activation?.verdict ?? null, ghostHost: env.ghostHost ?? null, falseGreen: env.falseGreen ?? null,
  }
  const isDesktopProfile = Boolean(profile && /^(?:desktop|app)(?:$|[-_])/i.test(profile))
  const hostVersion = isDesktopProfile && env.desktopApp?.hostVersion ? env.desktopApp.hostVersion : (env.globalDsh?.version ?? null)
  const hostSource = isDesktopProfile && env.desktopApp?.hostVersion ? 'desktop-app' : 'global-npm'
  if (profile) { stages.env.selectedProfile = profile; stages.env.hostSource = hostSource }
  if (env.desktopApp?.mismatch) stages.env.desktopMismatch = env.desktopApp.mismatch
  if ((env.overlayFindings?.length ?? 0) > 0) stages.env.warning = '覆盖层有旧包残留，先跑 env-heal 再谈适配（issue #263 类事故）。'
  else if ((env.sharedFarmFindings?.brokenCount ?? 0) > 0) stages.env.warning = `共享 node_modules 农场有 ${env.sharedFarmFindings.brokenCount} 条悬空软链（指向宿主 ${env.sharedFarmFindings.hostBackedBroken}），消费它们的插件会装载失败；env-heal 不覆盖这一层，需手工清。`

  let versionResult = null, officialTarget = hostVersion, pluginUpstream = null
  if (targetVersion) {
    officialTarget = targetVersion
    stages.version = { status: STAGE_STATUS.OK, resolution: { target: targetVersion, source: 'explicit-flag' } }
    versionResult = { resolution: stages.version.resolution }
  } else if (checkUpstream && hostVersion && !offline) {
    const s = Date.now()
    try {
      const [syncRes, upstreamRes] = await Promise.all([
        runGuideSync(hostVersion, { clone: false, branchSnapshot: true }),
        checkPrBaselineAsync(pluginDirAbs, { offline: false, checkNpm: true, allowDirtyOnHead: true }),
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
    try { pluginUpstream = await checkPrBaselineAsync(pluginDirAbs, { offline: false, checkNpm: true, allowDirtyOnHead: true }) } catch {}
  }

  const windowInfo = windowOverride || computeWindow({ peers: pluginPkg.peerDependencies || {}, compatibility: pluginPkg.dsh?.compatibility || null, engines: pluginPkg.engines || null, hostVersion, from: fromVersion, target: targetVersion || hostVersion || officialTarget })
  const { local: windowLocal, target: windowTarget } = windowInfo

  let guideRoot = explicitGuideRoot || null
  if (explicitGuideRoot) stages.guides = { status: STAGE_STATUS.OK, output: { guides: { source: 'explicit', root: explicitGuideRoot, versions: listGuideVersions(explicitGuideRoot) } } }
  else if (offline && !localGuidesOnly) stages.guides = { status: STAGE_STATUS.SKIPPED, reason: '--offline' }
  else if (offline && localGuidesOnly) {
    // 本地指南模式（宿主内批处理）：不联网，但复用已缓存的分支快照 / tag 指南做扫描。
    const local = resolveLocalGuideRoot(windowTarget || windowLocal)
    if (local.root) {
      guideRoot = local.root
      stages.guides = { status: STAGE_STATUS.OK, output: { guides: { source: local.source, root: local.root, versions: local.versions, localOnly: true } } }
    } else stages.guides = { status: STAGE_STATUS.SKIPPED, reason: '--offline 且本地无指南缓存' }
  } else {
    const g = await resolveGuidesForWindow({ windowLocal, windowTarget, offline, noClone, guideCache: shared.guideCache || null })
    if (g.stage) stages.guides = g.stage
    guideRoot = g.guideRoot
  }

  const tTypes = Date.now()
  stages.typesDiff = skipTypesDiff
    ? { status: STAGE_STATUS.SKIPPED, reason: '调用方跳过类型差分', durationMs: 0 }
    : { ...(await resolveTypesDiff({ offline, windowLocal, windowTarget, env, checkUpstream, guideRoot, shared })), durationMs: Date.now() - tTypes }

  const tSnap = Date.now()
  const snapshot = snapshotOverride || createPluginSnapshot(pluginDirAbs)
  const snapshotMs = Date.now() - tSnap

  let scanResult = null
  if (guideRoot && (windowTarget || scanAllGuides)) {
    const s = Date.now()
    try {
      scanResult = scanPluginFromGuideRoot(pluginDirAbs, guideRoot, { localVersion: windowLocal, targetVersion: windowTarget, synthesizedDir: synthesizedGuidesDir(), hostInfo: env.globalDsh ?? null, snapshot })
      const counts = criticalHighCounts(scanResult.findings)
      scanResult.criticalOrHigh = counts.unique
      scanResult.criticalOrHighEntries = counts.entries
      stages.scan = { status: STAGE_STATUS.OK, durationMs: Date.now() - s, output: scanResult }
    } catch (err) { stages.scan = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 500) } }
  }

  let auditReport = null
  const tAudit = Date.now()
  try {
    auditReport = auditPlugin(pluginDirAbs, { scanResult, targetVersion: windowTarget, hostInfo: env.globalDsh ?? null, capabilities: windowTarget === env.globalDsh?.version ? env.hostCapabilities : null, snapshot })
    stages.audit = { status: STAGE_STATUS.OK, durationMs: Date.now() - tAudit, scores: auditReport.scores, overallScore: auditReport.overallScore, findings: auditReport.findings.length }
  } catch (err) { stages.audit = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - tAudit, error: err.message?.slice(0, 500) } }

  // 默认产出 fixPlan（dry-run）；fix=true 时并入 fix 字段，applyFix=true 才落盘。
  let fixPlan = null, fixReport = null
  const tFix = Date.now()
  if (pluginPkg && snapshot) {
    const planned = planFix(pluginDirAbs, pluginPkg, snapshot, { apply: Boolean(fix && applyFix) })
    fixPlan = planned?.report || null
    if (fix && fixPlan) fixReport = fixPlan
  }
  stages.fix = { durationMs: Date.now() - tFix, ...(fixPlan ? { mode: fixPlan.mode, hasChanges: fixPlan.hasChanges } : { skipped: true }) }
  stages.snapshot = { durationMs: snapshotMs }

  let smokeResult = null
  const buildCheck = checkBuild(pluginDirAbs)
  if (!buildCheck.ok) {
    stages.smoke = { status: SMOKE_STATUS.ERROR, stage: 'entry_resolution', error: buildCheck.entryRel ? `未找到构建入口产物: ${buildCheck.entryRel}。请先执行构建 (如 pnpm run build 或 npm run build)。` : buildCheck.reason }
  } else if (!noSmoke) {
    const s = Date.now()
    try {
      smokeResult = await runQuickSmoke(pluginDirAbs)
      stages.smoke = { status: smokeResult.success ? STAGE_STATUS.OK : STAGE_STATUS.ERROR, durationMs: Date.now() - s, output: smokeResult, ...(smokeResult.success ? {} : { stage: smokeResult.stage, error: smokeResult.error }) }
      if (smokeResult.success && auditReport) {
        const slowReasons = []
        if (typeof smokeResult.importMs === 'number' && smokeResult.importMs > SLOW_IMPORT_MS) slowReasons.push(`import ${smokeResult.importMs}ms > ${SLOW_IMPORT_MS}ms`)
        if (typeof smokeResult.applyMs === 'number' && smokeResult.applyMs > SLOW_APPLY_MS) slowReasons.push(`apply ${smokeResult.applyMs}ms > ${SLOW_APPLY_MS}ms`)
        if (slowReasons.length) {
          auditReport.findings.push({
            dimension: 'performance', severity: 'MEDIUM', priority: 'P1', rule: 'smoke-slow-boot',
            file: smokeResult.entry || 'package.json',
            title: `冷启动冒烟耗时偏高 (${slowReasons.join(', ')})`,
            detail: '插件模块导入或 apply() 初始化偏慢会直接拖慢宿主启动；建议延迟加载重型依赖、移除启动期同步 I/O。',
          })
          auditReport.scores.performance = Math.max(60, (auditReport.scores.performance ?? 100) - 10)
          auditReport.overallScore = Math.round((auditReport.scores.performance + auditReport.scores.resilience + auditReport.scores.contextBudget + auditReport.scores.lifecycle + auditReport.scores.standards) / 5)
          if (auditReport.priorityCounts) auditReport.priorityCounts.P1 = (auditReport.priorityCounts.P1 || 0) + 1
          if (stages.audit?.status === STAGE_STATUS.OK) {
            stages.audit.scores = auditReport.scores
            stages.audit.overallScore = auditReport.overallScore
            stages.audit.findings = auditReport.findings.length
          }
        }
      }
    } catch (err) {
      stages.smoke = { status: STAGE_STATUS.ERROR, durationMs: Date.now() - s, error: String(err?.message || err).slice(0, 1000) }
    }
  }

  return {
    pluginDir: pluginDirAbs, pluginPkg, env, profile, isDesktopProfile, hostVersion, hostSource,
    officialTarget, versionResult, pluginUpstream, windowInfo, guideRoot, snapshot,
    scanResult, auditReport, fixPlan, fixReport, smokeResult, buildCheck,
    stages, startedAt,
    cuaVerifyPlan: cuaVerifyPlanFor(pluginPkg, env, profile),
  }
}

export function compactBlockers(scanResult, auditReport) {
  const scanBlockers = (scanResult?.findings || [])
    .filter((f) => ['critical', 'high'].includes(String(f.severity || '').toLowerCase()))
    .map((f) => ({ source: 'scan', severity: f.severity, symbol: f.symbol, file: f.file, line: f.line, message: f.message || f.detail }))
  const auditBlockers = (auditReport?.findings || [])
    .filter((f) => f.priority === 'P0' || f.priority === 'P1')
    .map((f) => ({ source: 'audit', priority: f.priority, dimension: f.dimension, file: f.file, title: f.title }))
  const seen = new Set()
  return [...scanBlockers, ...auditBlockers].filter((b) => {
    const key = b.source === 'scan' ? `${b.file ?? ''}\0${b.line ?? ''}\0${b.symbol ?? ''}` : `${b.file ?? ''}\0${b.title ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function compactRunOutput({ pluginPkg, hostVersion, windowLocal, windowTarget, auditReport, smokeReport, typecheck, realSmoke, fixReport, cuaVerifyPlan, blockers, exitFail }) {
  return {
    success: !exitFail, plugin: `${pluginPkg.name}@${pluginPkg.version}`, host: hostVersion ?? '未知', window: `${windowLocal} → ${windowTarget}`,
    overallScore: auditReport?.overallScore ?? null, priorityCounts: auditReport?.priorityCounts ?? { P0: 0, P1: 0, P2: 0, P3: 0 },
    ...(auditReport?.unreadablePatch ? { unreadablePatch: auditReport.unreadablePatch } : {}),
    smoke: smokeReport?.success != null ? { success: smokeReport.success, stage: smokeReport.stage, durationMs: smokeReport.durationMs, ...(smokeReport.importMs != null ? { importMs: smokeReport.importMs, applyMs: smokeReport.applyMs } : {}) } : { skipped: true },
    typecheck: typecheck?.status ?? TYPECHECK_STATUS.SKIPPED, realSmoke: realSmoke ? { status: realSmoke.status } : undefined,
    ...(fixReport ? { fix: fixReport } : {}),
    ...(cuaVerifyPlan ? { cuaVerifyPlan } : {}),
    blockers, verdict: exitFail ? 'FAIL' : 'PASS',
  }
}

/**
 * 完整单插件运行（run.mjs / cli check 使用）：分析内核 + typecheck/tests/realSmoke + 账本直通 + 日志。
 * 不打印、不 process.exit，返回 { exitFail, output, verdictLines, fastPass }。
 */
export async function runPluginCheck(pluginDir, options = {}) {
  const {
    toolDir, toolVersion = null, targetVersion = null, fromVersion = null, profile = null,
    offline = false, noClone = false, noSmoke = false, noTypecheck = false, noLog = false,
    realSmoke = false, runTests = false, strict = false, force = false, checkUpstream = false,
    fix = false, apply = false, compact = false, shared = {}, batch = false, guideRoot = null,
  } = options
  const currentToolVersion = toolVersion || '0.0.0'
  const pluginDirAbs = path.resolve(pluginDir)
  const startedAt = Date.now()
  const pluginPkg = readPackageJsonStrict(pluginDirAbs)

  // 账本直通（三元版本一致且源码无修改）：只用轻量宿主定位，不做完整 probeEnvironment；
  // 未命中直通时再交给 analyzePlugin 做一次完整环境探测，避免同轮两次探测。
  const selectedProfile = profile
  const isDesktopProfile = Boolean(selectedProfile && /^(?:desktop|app)(?:$|[-_])/i.test(selectedProfile))
  const desktopApp = isDesktopProfile ? probeDesktopApp() : null
  const preHostVersion = isDesktopProfile && desktopApp?.hostVersion ? desktopApp.hostVersion : (findGlobalDsh()?.version ?? null)
  const pluginName = pluginPkg?.name ?? null
  const lastRun = pluginName ? getLatestSuccessfulRun(pluginName) : null
  const isCustomRun = Boolean(fromVersion || targetVersion || selectedProfile || realSmoke || runTests || force || strict || fix || checkUpstream)
  if (lastRun && !isCustomRun && preHostVersion && pluginPkg?.version) {
    const isHostSame = lastRun.hostVersion === preHostVersion
    const canFastPass = isHostSame && lastRun.pluginVersion === pluginPkg.version && Boolean(lastRun.toolVersion) && lastRun.toolVersion === currentToolVersion
      && isPluginUnmodifiedSince(pluginDirAbs, lastRun.time) && lastRun.auditScore != null && lastRun.findings != null
    if (canFastPass) {
      const fastNotice = `[账本直通] 插件 ${pluginName}@${pluginPkg.version} 在宿主 ${preHostVersion} 下已于 ${lastRun.time} 验证通过（体检 ${lastRun.auditScore ?? 100}分，无 critical/high；--force 可重跑）。`
      if (!batch) process.stderr.write(`\n${fastNotice}\n\n`)
      const fastEnv = pluginPkg.dsh?.client
        ? probeEnvironment(pluginDirAbs, { skipTsconfig: true, skipActivation: true, skipProcesses: true })
        : null
      const cuaPlan = cuaVerifyPlanFor(pluginPkg, fastEnv, selectedProfile)
      if (!noLog) {
        writeRunLog({
          time: new Date().toISOString(), plugin: { name: pluginName, version: pluginPkg.version, dir: pluginDirAbs },
          tool: { version: currentToolVersion }, host: { version: preHostVersion },
          window: lastRun.window || { local: preHostVersion, target: preHostVersion },
          phases: lastRun.phases || { scan: STAGE_STATUS.OK, smoke: SMOKE_STATUS.OK, typecheck: TYPECHECK_STATUS.SKIPPED, realSmoke: null },
          fastPass: true, findings: lastRun.findings ?? 0, criticalOrHigh: lastRun.criticalOrHigh ?? 0, auditScore: lastRun.auditScore,
          smoke: lastRun.smoke ?? (lastRun.phases?.smoke === SMOKE_STATUS.OK ? true : null), durationMs: Date.now() - startedAt,
        }, { toolDir })
      }
      const output = {
        success: true, plugin: `${pluginName}@${pluginPkg.version}`, host: preHostVersion,
        window: `${lastRun.window?.local ?? preHostVersion} → ${lastRun.window?.target ?? preHostVersion}`,
        overallScore: lastRun.auditScore ?? null, priorityCounts: { P0: 0, P1: 0, P2: 0, P3: 0 },
        smoke: { success: true, skipped: 'fast-pass' }, typecheck: TYPECHECK_STATUS.SKIPPED, blockers: [], verdict: 'PASS', fastPass: true,
        ...(cuaPlan ? { cuaVerifyPlan: cuaPlan } : {}),
      }
      return { exitFail: false, output, verdictLines: [fastNotice], fastPass: true }
    }
    if (!isHostSame) process.stderr.write(`\n[版本跃迁] 检测到宿主从 ${lastRun.hostVersion} 变更为 ${preHostVersion}，启动靶向差分分析...\n`)
  }

  const analysis = await analyzePlugin(pluginDirAbs, {
    targetVersion, fromVersion, profile: selectedProfile, offline, noClone, noSmoke, checkUpstream, fix, applyFix: apply, shared, guideRoot,
  })
  const { env, hostVersion, hostSource, officialTarget, versionResult, pluginUpstream, windowInfo, auditReport, scanResult, fixPlan, fixReport, smokeResult, stages } = analysis
  const { local: windowLocal, target: windowTarget } = windowInfo

  // typecheck / tests / real-smoke（动作层，保持 run.mjs 语义）：三者无依赖，并行等子进程。
  const [realSmokeRes] = await Promise.all([
    realSmoke ? runRealSmokeAsync(pluginDirAbs, { toolDir }) : Promise.resolve(null),
    (async () => {
      if (!noTypecheck) await runTypecheck(pluginDirAbs, pluginPkg, stages)
      if (runTests) stages.tests = pluginPkg.scripts?.test ? await runNpmScriptAsync(pluginDirAbs, 'test', { timeout: 120_000 }) : { status: TYPECHECK_STATUS.SKIPPED, reason: '未声明 test script' }
    })(),
  ])

  const guideError = stages.guides?.error || stages.guides?.output?.guides?.error || null
  const skipReason = guideError ? `指南拉取失败: ${String(guideError).slice(0, 200)}`
    : stages.scan?.error ? `扫描执行失败: ${String(stages.scan.error).slice(0, 200)}`
    : stages.guides?.status === STAGE_STATUS.SKIPPED && stages.guides?.reason ? `本轮跳过取指南（${stages.guides.reason}）`
    : windowLocal && windowTarget ? '无指南根或无窗口' : '扫描窗口缺失（本机宿主版本或目标版本未定）'
  const coverage = buildCoverage(scanResult, windowLocal, windowTarget, scanResult ? null : skipReason)
  const cuaPlan = analysis.cuaVerifyPlan
  const smokeReport = projectSmokeReport(smokeResult, stages.smoke)

  const report = {
    time: new Date().toISOString(), plugin: { name: pluginPkg.name, version: pluginPkg.version, dir: pluginDirAbs }, tool: { version: toolVersion },
    host: { version: hostVersion, ...(selectedProfile ? { profile: selectedProfile, source: hostSource } : {}), officialTarget, versionVerdict: versionResult?.resolution?.verdict ?? null, versionReason: versionResult?.resolution?.reason ?? null },
    window: { local: windowLocal, target: windowTarget, source: windowInfo.source, fallback: windowInfo.fallback },
    env: stages.env, version: versionResult?.resolution ?? null, guides: stages.guides?.output?.guides ?? null,
    ...(pluginUpstream ? { pluginUpstream } : {}), typesDiff: stages.typesDiff ?? null,
    scan: scanResult
      ? { findingCount: scanResult.findingCount, bySeverity: scanResult.bySeverity, criticalOrHigh: scanResult.criticalOrHigh, criticalOrHighEntries: scanResult.criticalOrHighEntries, hostVerification: scanResult.hostVerification, guidesConsidered: scanResult.guidesConsidered, docGapCount: scanResult.docGapCount ?? 0, docGapSymbols: scanResult.docGapSymbols ?? [], ...(scanResult.unreadableGuides?.length ? { unreadableGuides: scanResult.unreadableGuides } : {}), coverage, findings: scanResult.findings }
      : { findingCount: null, skipped: true, reason: skipReason, coverage, error: Boolean(stages.guides?.error || stages.scan?.error) },
    audit: auditReport ? { scores: auditReport.scores, overallScore: auditReport.overallScore, priorityCounts: auditReport.priorityCounts, findings: auditReport.findings, versionAdvice: auditReport.versionAdvice ?? null, peerPatch: auditReport.peerPatch ?? null, compatPatch: auditReport.compatPatch ?? null, ...(auditReport.unreadablePatch ? { unreadablePatch: auditReport.unreadablePatch } : {}) } : null,
    ...(fixPlan ? { fixPlan } : {}),
    ...(fixReport ? { fix: fixReport } : {}),
    ...(cuaPlan ? { cuaVerifyPlan: cuaPlan } : {}),
    smoke: smokeReport,
    typecheck: stages.typecheck ?? { skipped: true },
    ...(stages.tests ? { tests: stages.tests } : {}), realSmoke: realSmokeRes, durationMs: Date.now() - startedAt,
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
  else if (coverage && !coverage.complete) verdictLines.push(`⚠ 官方指南只覆盖到 ${coverage.coveredUpTo || '无'}，不能当查干净；宿主事实用 node scripts/seams.mjs <符号> 查（按宿主版本建索引，不依赖指南）`)
  else if (report.scan?.guidesConsidered === 0 && !emptyCorridor) verdictLines.push('⚠ 本轮指南覆盖 0 条变更，不等于查干净')
  if (criticalOrHigh > 0) verdictLines.push(`⚠ critical/high 命中 ${criticalOrHigh} 个位置${criticalOrHighEntries > criticalOrHigh ? `（指南级 ${criticalOrHighEntries} 条）` : ''}`)
  else if (report.scan?.findingCount != null) verdictLines.push(`扫描命中 ${report.scan.findingCount} 处（无 critical/high）`)
  if ((report.scan?.docGapCount ?? 0) > 0) verdictLines.push(`⚠ 其中 ${report.scan.docGapCount} 处为包面差分 doc-gap（${(report.scan.docGapSymbols || []).join('、')}）`)
  if (report.audit) verdictLines.push(`体检 ${report.audit.overallScore}/100（性能 ${report.audit.scores.performance}/弹性 ${report.audit.scores.resilience}/预算 ${report.audit.scores.contextBudget}/生命周期 ${report.audit.scores.lifecycle}/规范 ${report.audit.scores.standards ?? 100}）${report.audit.unreadablePatch ? ` ⚠ ${report.audit.unreadablePatch.file} 读不到（${report.audit.unreadablePatch.error}），!!js 检查未核查` : ''}`)
  if (fixReport) verdictLines.push(`自动修补（${fixReport.mode}）：代码变换 ${fixReport.transforms} 处、peer 迁移 ${fixReport.moves} 处${fixReport.backupRel ? `（已备份至 ${fixReport.backupRel}）` : ''}`)
  if (smokeReport?.status === SMOKE_STATUS.ERROR || smokeReport?.success === false) verdictLines.push(`⚠ 冒烟阻断（${smokeReport.stage || 'runtime_execution'}）——${String(smokeReport.error || '').split('\n')[0]}`)
  else if (smokeReport?.success != null) verdictLines.push(`冒烟通过（${smokeReport.registeredToolsCount} 工具，${smokeReport.durationMs}ms）`)
  if (report.typecheck?.status === TYPECHECK_STATUS.FAIL) verdictLines.push(`${report.typecheck.script || 'typecheck'} 红`)
  else if (report.typecheck?.status === TYPECHECK_STATUS.OK) verdictLines.push(`${report.typecheck.script || 'typecheck'} 通过`)
  if (realSmokeRes?.status === REAL_SMOKE_STATUS.FAIL) verdictLines.push('⚠ 真冷启动失败')

  if (!noLog) { const logged = writeRunLog(report, { toolDir }); if (logged) verdictLines.push(`日志: ${logged.file}`) }

  const scanUnknown = Boolean(report.scan?.skipped) || report.scan?.coverage?.complete === false
  const strictFail = strict && scanUnknown
  const exitFail = criticalOrHigh > 0 || isFailureStatus(report.typecheck?.status) || isFailureStatus(report.tests?.status) || realSmokeRes?.status === REAL_SMOKE_STATUS.FAIL || strictFail

  let output = report
  if (compact) {
    output = compactRunOutput({
      pluginPkg, hostVersion, windowLocal, windowTarget, auditReport, smokeReport, typecheck: report.typecheck, realSmoke: realSmokeRes,
      fixReport, cuaVerifyPlan: cuaPlan, blockers: compactBlockers(scanResult, auditReport), exitFail,
    })
  }
  return { exitFail, output, verdictLines, fastPass: false }
}
