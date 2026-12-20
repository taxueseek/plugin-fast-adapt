#!/usr/bin/env node
// fleet-sweep.mjs —— DSH 插件集群批量治理与多维巡检入口。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { printJson, isPluginForm } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { auditPlugin, peerPatchFor, compatPatchFor } from './plugin-audit.mjs'
import { checkBuild, cuaVerifyPlanFor } from './lib/engine.mjs'
import { readPackageJson, readPackageJsonStrict, probePackageJson } from './lib/package-json.mjs'
import { NO_BACKUP, backupBeforeWrite } from './lib/backup.mjs'
import { diagnoseLogs } from './log-doctor.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { usageError } from './lib/usage.mjs'
import { writeRunLog, toolStamp, RUN_KIND } from './lib/runlog.mjs'
import { cacheRoot } from './lib/cache-root.mjs'
import { listAsarDshPackages } from './lib/desktop-app.mjs'
import { hasHostPackage } from './lib/host-scope.mjs'
import { checkPrBaselineAsync, PR_BASELINE_STATES } from './lib/pr-gate.mjs'
import { BUILD_STATUS, LIFECYCLE_STATE, HEALTH_STATUS, GHOST_HOST_VERDICT, PKG_PROBE_STATUS } from './lib/run-states.mjs'
import { dirFingerprint, isTruncatedFingerprint, packageContentFingerprint, writeJsonAtomic, readJsonSafe } from './lib/fingerprint.mjs'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const FLEET_USAGE = [
  '用法: node scripts/fleet-sweep.mjs [目录...] [选项]',
  '  --installed | --workspace | --profile <名> | --dedupe | --web | --app/--desktop',
  '  --running | --disabled | --apply-compat | --include-official',
  '  --pr-ready | --offline | --json | --strict | --target <版本>',
].join('\n')

const WORKSPACE_SKIP_DIRS = new Set(['node_modules', 'tmp', 'temp', 'fixtures', '__fixtures__', 'testdata'])
const realpathOf = (p) => { try { return fs.realpathSync(p) } catch { return p } }

function parseArgs(argv) {
  const dirs = [], f = { installed: false, workspaceOnly: false, json: false, strict: false, target: null, profile: null, dedupe: false, filterWeb: false, filterApp: false, filterRunning: false, filterDisabled: false, applyCompat: false, includeOfficial: false, prReady: false, offline: false }
  const boolMap = { '--installed': 'installed', '--workspace': 'workspaceOnly', '--web': 'filterWeb', '--app': 'filterApp', '--desktop': 'filterApp', '--running': 'filterRunning', '--disabled': 'filterDisabled', '--include-official': 'includeOfficial', '--pr-ready': 'prReady', '--offline': 'offline', '--dedupe': 'dedupe', '--json': 'json', '--strict': 'strict' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { process.stdout.write(`${FLEET_USAGE}\n`); process.exit(0) }
    else if (a === '--apply-compat') { f.applyCompat = true }
    else if (a === '--target') f.target = argv[++i] ?? null
    else if (a === '--profile') f.profile = argv[++i] ?? null
    else if (boolMap[a]) f[boolMap[a]] = true
    else if (!a.startsWith('--')) dirs.push(path.resolve(a))
    else usageError(FLEET_USAGE, `未知参数「${a}」`, 1)
  }
  return { dirs, ...f }
}

export { discoverWorkspacePlugins as discoverPlugins, inspectPluginItem as inspectPlugin, checkBuild }

export function discoverWorkspacePlugins(roots = [process.cwd()]) {
  const cands = new Set()
  for (const root of roots) {
    if (!fs.existsSync(root)) continue
    if (fs.existsSync(path.join(root, 'package.json'))) cands.add(root)
    try {
      for (const e of fs.readdirSync(root, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.') || WORKSPACE_SKIP_DIRS.has(e.name)) continue
        const sub = path.join(root, e.name), subPkg = path.join(sub, 'package.json'), hasSubPkg = fs.existsSync(subPkg)
        if (hasSubPkg && isPluginForm(readPackageJson(subPkg))) cands.add(sub)
        if (e.name === 'packages' || e.name === 'plugins' || (!hasSubPkg && !/^\d{4}-\d{2}-\d{2}/.test(e.name))) {
          const isGroup = e.name !== 'packages' && e.name !== 'plugins'
          try {
            for (const s of fs.readdirSync(sub, { withFileTypes: true })) {
              if (!s.isDirectory() || s.name.startsWith('.') || WORKSPACE_SKIP_DIRS.has(s.name)) continue
              const leaf = path.join(sub, s.name)
              if (isGroup ? isPluginForm(readPackageJson(leaf)) : fs.existsSync(path.join(leaf, 'package.json'))) cands.add(leaf)
            }
          } catch {}
        }
      }
    } catch {}
  }
  return [...cands].sort()
}

const pkgNameIndexCache = new Map()
function packageNameIndex(baseHome, profile) {
  const key = `${baseHome}\0${profile || ''}`
  if (pkgNameIndexCache.has(key)) return pkgNameIndexCache.get(key)
  const index = new Map()
  for (const root of [profile ? path.join(baseHome, 'profiles', profile, 'node_modules') : null, path.join(baseHome, 'profiles', 'node_modules')].filter(Boolean)) {
    let top
    try { top = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const e of top) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue
      if (e.name.startsWith('@')) {
        try {
          for (const s of fs.readdirSync(path.join(root, e.name), { withFileTypes: true })) {
            if ((s.isDirectory() || s.isSymbolicLink()) && !index.has(`${e.name}/${s.name}`)) index.set(`${e.name}/${s.name}`, path.join(root, e.name, s.name))
          }
        } catch {}
      } else if (!index.has(e.name)) index.set(e.name, path.join(root, e.name))
    }
  }
  pkgNameIndexCache.set(key, index)
  return index
}

function resolveByPkgName(index, pkgName) {
  if (index.has(pkgName)) return index.get(pkgName)
  const suffix = `-${pkgName}`
  let best = null
  for (const name of index.keys()) if (name.endsWith(suffix) && (best === null || name.length < best.length)) best = name
  return best === null ? null : index.get(best)
}

export function resolveInstalledPluginDir(pkgName, profile, dshHome = null) {
  if (!pkgName) return null
  const baseHome = dshHome || process.env.DSH_PFA_DSH_HOME || path.join(os.homedir(), '.dsh')
  const parts = pkgName.split('/')
  const cands = [profile ? path.join(baseHome, 'profiles', profile, 'node_modules', ...parts) : null, path.join(baseHome, 'profiles', 'node_modules', ...parts), path.join(baseHome, 'plugins', ...parts)].filter(Boolean)
  for (const c of cands) { try { if (fs.existsSync(path.join(c, 'package.json'))) return realpathOf(c) } catch {} }
  const byName = resolveByPkgName(packageNameIndex(baseHome, profile), pkgName)
  return byName && fs.existsSync(path.join(byName, 'package.json')) ? realpathOf(byName) : null
}

export function applyCompatAndPeerPatch(pluginDir, { targetVersion = null, peerPatch = null, compatPatch = null } = {}) {
  const pkgPath = path.join(path.resolve(pluginDir), 'package.json')
  if (!fs.existsSync(pkgPath)) return { updated: false, changes: [], ...NO_BACKUP }
  const pkg = readPackageJsonStrict(pluginDir), changes = []
  for (const p of peerPatch ?? (targetVersion ? peerPatchFor(pkg, targetVersion) : [])) {
    if (pkg.peerDependencies?.[p.package] !== undefined && pkg.peerDependencies[p.package] !== p.to) {
      pkg.peerDependencies[p.package] = p.to
      changes.push({ kind: 'peer', field: `peerDependencies.${p.package}`, from: p.from, to: p.to })
    }
  }
  for (const c of compatPatch ?? (targetVersion ? compatPatchFor(pkg, targetVersion) : [])) {
    if (c.field === 'dsh.compatibility.dsh') {
      ((pkg.dsh ||= {}).compatibility ||= {}).dsh = c.to
      changes.push({ kind: 'compat', field: c.field, from: c.from, to: c.to })
    } else if (c.field.startsWith('dsh.compatibility.dshReleases.')) {
      (((pkg.dsh ||= {}).compatibility ||= {}).dshReleases ||= {})[c.field.slice('dsh.compatibility.dshReleases.'.length)] = c.to
      changes.push({ kind: 'compat', field: c.field, from: c.from, to: c.to })
    } else if (c.field === 'engines.dsh') {
      (pkg.engines ||= {}).dsh = c.to
      changes.push({ kind: 'compat', field: c.field, from: c.from, to: c.to })
    }
  }
  if (!changes.length) return { updated: false, changes, ...NO_BACKUP }
  const backup = backupBeforeWrite(pluginDir, ['package.json'])
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  return { updated: true, changes, ...backup }
}

const platformOfProfile = (prof) => prof === 'web' ? 'web' : prof?.includes('desktop') ? 'app' : 'core'

export function discoverAllPlugins(targetDirs = [], { scanInstalled = true, scanWorkspace = true, envData = null, includeOfficial = false } = {}) {
  const list = [], dshHome = envData?.dshDir || process.env.DSH_PFA_DSH_HOME || null
  const hostLoc = envData?.globalDsh?.location ? path.resolve(envData.globalDsh.location) : null

  if (scanInstalled && envData) {
    const runningProfs = new Set()
    for (const p of envData.runningProcesses || []) {
      const m = p.command?.match(/\bdsh\s+(web|desktop|serve|tui|headless)\b/)
      if (m) runningProfs.add(m[1])
      else if (p.command?.includes('DeepSeek Harness.app')) runningProfs.add('desktop')
    }
    for (const group of envData.installedPlugins || []) {
      const prof = group.profile, seen = new Set()
      for (const entry of group.patchEntries || []) {
        const pkgName = entry.match(/^-\s+([^\s]+)/)?.[1]
        if (!pkgName || pkgName.startsWith('-') || pkgName === 'insert:' || seen.has(pkgName)) continue
        const resolvedDir = resolveInstalledPluginDir(pkgName, prof, dshHome)
        const inHost = Boolean(resolvedDir && hostLoc && (resolvedDir === hostLoc || resolvedDir.startsWith(hostLoc + path.sep)))
        if (!includeOfficial && (inHost || (!resolvedDir && pkgName.startsWith('@deepseek-ai/dsh-')))) continue
        seen.add(pkgName)
        const disabled = entry.includes('disabled: true') || group.globalPatchEntries?.some((e) => e.includes(pkgName) && e.includes('disabled: true'))
        const state = disabled ? LIFECYCLE_STATE.DISABLED : runningProfs.has(prof) ? LIFECYCLE_STATE.RUNNING : LIFECYCLE_STATE.ENABLED
        list.push({ sourceType: 'INSTALLED', name: pkgName, dir: resolvedDir, profile: prof, platform: platformOfProfile(prof), state, installed: true })
      }
    }
  }
  if (scanWorkspace) {
    for (const dir of discoverWorkspacePlugins(targetDirs.length ? targetDirs : [process.cwd()])) {
      const pkg = readPackageJson(dir)
      const platform = (pkg?.dsh?.client?.platform === 'web' || fs.existsSync(path.join(dir, 'client'))) ? 'web'
        : (String(pkg?.name).includes('desktop') || fs.existsSync(path.join(dir, 'desktop'))) ? 'app' : 'core'
      list.push({ sourceType: 'WORKSPACE', name: pkg?.name || path.basename(dir), dir, profile: 'workspace', platform, state: LIFECYCLE_STATE.WORKSPACE, installed: false })
    }
  }
  return list
}

export function discoverHostLogOnlyPlugins(runs, rawList, { dshHome = null, profiles = [], includeOfficial = false } = {}) {
  const known = new Set(rawList.map((i) => i.name))
  const knownDirs = new Set(rawList.map((i) => i.dir && realpathOf(i.dir)).filter(Boolean))
  const seen = new Set(), out = []
  for (const run of runs || []) {
    const failures = [
      ...(run.failedPlugins || []).map((f) => f.package || f.plugin),
      ...(run.inactiveEntries || []).map((e) => e.package || e.id),
      ...(run.skippedBundles || []).map((s) => s.package || s.bundle),
    ]
    for (const name of failures) {
      if (!name || seen.has(name) || known.has(name) || (!includeOfficial && name.startsWith('@deepseek-ai/'))) continue
      seen.add(name)
      let dir = null, foundProf = null
      for (const prof of profiles.length ? profiles : [null]) {
        const d = resolveInstalledPluginDir(name, prof, dshHome)
        if (d) { dir = d; foundProf = prof; break }
      }
      if (dir && knownDirs.has(realpathOf(dir))) continue
      out.push({ sourceType: 'HOST-LOG', name, dir, profile: foundProf || 'host-log', platform: platformOfProfile(foundProf), state: LIFECYCLE_STATE.ENABLED, installed: true })
    }
  }
  return out
}

/** 审计器自身异常（代码 bug/宿主数据畸形）不是插件结论：不给 0 分、不计 CRITICAL/HIGH，
 *  标成「未完成体检」的 MEDIUM 披露且不写持久缓存——否则一次工具异常会被缓存成插件罪状，
 *  指纹不变就一直挂在看板上（2026-12-18 asarPackages.has 实录）。 */
export function auditToolFailure(err) {
  return {
    overallScore: null,
    scores: {},
    findings: [{ severity: 'MEDIUM', title: `审计未完成：审计器自身异常（${String(err?.message || err).slice(0, 300)}），本条不是插件问题，需修工具后重跑` }],
    auditError: true,
  }
}

// 包级（pkg:name@version）缓存跨目录复用的内容同源判据。
// name@version 只对不可变的注册表发布包是身份保证；本地 link/file 安装、同版本反复构建拷贝
// （2026-12-18 实录：三个 profile 的 dsh-connector-hub 同为 0.1.0，diag2 是不同构建）会让同名同版本
// 目录内容不同，直接复用结论会把一个目录的问题漏到另一个目录。物理同源（符号链接/同一真实目录）
// 或跨目录内容指纹一致才允许复用；指纹缺失、截断、读失败一律按不同源处理，宁可重算也不借结论。
export function samePackageContent(sourceDir, candidateDir) {
  if (!sourceDir || !candidateDir) return false
  if (realpathOf(sourceDir) === realpathOf(candidateDir)) return true
  const a = packageContentFingerprint(sourceDir), b = packageContentFingerprint(candidateDir)
  if (!a || !b) return false
  return a === b
}

// dirKey 是目录级指纹缓存，命中即可用；pkgKey 是单进程内的同名包去重，必须额外校验内容同源。
// 主线程巡检与 worker 预取规划共用这一个判定，避免两处缓存命中口径漂移。
function cachedAuditFor(auditCache, { dir, dirKey, pkgKey }) {
  if (!auditCache) return null
  const byDir = dirKey ? auditCache.get(dirKey) : null
  if (byDir) return byDir
  if (pkgKey) {
    const byPkg = auditCache.get(pkgKey)
    if (byPkg && samePackageContent(byPkg.sourceDir, dir)) return byPkg
  }
  return null
}

// package.json 缺失/非法时审计器无法建立包模型（auditPlugin 会硬抛）。这是插件自身的安装或构建
// 损坏，不是审计工具异常：不能走 auditToolFailure 的“工具 bug、不缓存”通道。
// 非法 JSON 的具体原因已由 checkBuild 判为 BROKEN 并给出，这里不再重复扣一条 MEDIUM；
// 缺 package.json 时 checkBuild 按 N/A 放行，需要一条 MEDIUM 防止空目录被当成健康。
// 结论允许按目录指纹缓存：清单被修复后 mtime/size 变化，dir 缓存自动失效重审。
function manifestUnreadableAudit(probe) {
  if (probe?.status === PKG_PROBE_STATUS.CORRUPT) {
    return { overallScore: null, scores: {}, findings: [], peerPatch: [], compatPatch: [] }
  }
  return {
    overallScore: null,
    scores: {},
    findings: [{ severity: 'MEDIUM', title: '缺少 package.json，无法完成体检；插件目录可能不完整或已被清理' }],
    peerPatch: [],
    compatPatch: [],
  }
}

export function inspectPluginItem(rawItem, { hostInfo = null, targetVersion = null, envData = null, applyCompat = false, auditCache = null, asarPackages = null, hostScopePackages = null, logFailures = null, logFailuresByDir = null, logFailuresByProfile = null, logFailuresByDirByProfile = null, prefetched = null } = {}) {
  const item = typeof rawItem === 'string' ? { name: path.basename(rawItem), dir: rawItem, profile: 'workspace', platform: 'core', state: LIFECYCLE_STATE.WORKSPACE, installed: false, sourceType: 'WORKSPACE' } : rawItem
  const dir = item.dir, bareName = String(item.name || '').replace(/^@deepseek-ai\//, ''), suffix = `-${bareName}`
  const matchHostPkg = (set, exact) => Boolean(set && (hasHostPackage(set, exact) || (bareName.includes('-') && [...set].some((p) => p.endsWith(suffix)))))
  const hostScopePkgs = hostScopePackages ?? (item.installed && !dir && hostInfo?.location ? (() => { try { return new Set(fs.readdirSync(path.join(hostInfo.location, 'node_modules', '@deepseek-ai'))) } catch { return null } })() : null)
  const isHostBundled = Boolean(item.installed && !dir && (String(item.name || '').startsWith('@deepseek-ai/') || matchHostPkg(asarPackages, `@deepseek-ai/dsh-${bareName}`) || matchHostPkg(hostScopePkgs, `dsh-${bareName}`)))
  const isUnloadResidual = Boolean(item.installed && !dir && !isHostBundled)

  const appHostVer = envData?.desktopApp?.hostVersion || null
  const platformTarget = item.platform === 'app' && appHostVer ? appHostVer : null
  const effectiveTarget = platformTarget || targetVersion || hostInfo?.version || null
  const pkgProbe = dir ? probePackageJson(dir) : null
  const pkg = pkgProbe?.pkg || { name: item.name, version: '0.0.0' }
  const manifestUnreadable = Boolean(dir && pkgProbe && (pkgProbe.status === PKG_PROBE_STATUS.CORRUPT || pkgProbe.status === PKG_PROBE_STATUS.MISSING))
  const useAsar = item.platform === 'app' && Boolean(asarPackages)
  const dirKey = dir && !applyCompat && auditCache ? `${dir}\0${effectiveTarget || ''}\0${useAsar ? 'asar' : 'npm'}` : null
  const pkgKey = dir && item.installed && !applyCompat && auditCache && pkg.name && pkg.version && pkg.version !== '0.0.0' ? `pkg:${pkg.name}@${pkg.version}\0${effectiveTarget || ''}\0${useAsar ? 'asar' : 'npm'}` : null
  const cached = cachedAuditFor(auditCache, { dir, dirKey, pkgKey })

  const build = cached ? cached.build : prefetched?.build || (dir ? checkBuild(dir) : { ok: true, status: BUILD_STATUS.NOT_APPLICABLE })
  let platformHostInfo = platformTarget && hostInfo ? { ...hostInfo, version: platformTarget } : hostInfo
  if (useAsar && platformHostInfo) platformHostInfo = { ...platformHostInfo, asarPackages }
  const caps = item.platform === 'app' ? envData?.desktopCapabilities : envData?.hostCapabilities
  let audit = cached?.audit || prefetched?.audit || null
  if (!audit) {
    if (dir && manifestUnreadable) audit = manifestUnreadableAudit(pkgProbe)
    else if (dir) {
      try { audit = auditPlugin(dir, { hostInfo: platformHostInfo, targetVersion: effectiveTarget, capabilities: caps }) }
      catch (err) { audit = auditToolFailure(err) }
    } else if (isHostBundled) audit = { overallScore: null, scores: {}, findings: [], peerPatch: [], compatPatch: [], hostBundled: true }
    else if (isUnloadResidual) {
      audit = { overallScore: null, scores: {}, findings: [{ severity: 'MEDIUM', title: item.sourceType === 'HOST-LOG' ? '目录未解析: 宿主日志点名但按约定路径找不到插件目录，无法体检' : '目录未解析: profile 已声明但按约定路径找不到插件目录（可能为卸载残留、条目 id 与包名不同名或装在约定外位置），无法体检' }], peerPatch: [], compatPatch: [], unloadResidual: true }
    } else audit = { overallScore: 100, scores: { performance: 100, resilience: 100, contextBudget: 100, lifecycle: 100 }, findings: [], peerPatch: [], compatPatch: [] }
    if (dirKey && !audit.auditError) auditCache.set(dirKey, { build, audit })
    if (pkgKey && !audit.auditError) auditCache.set(pkgKey, { sourceDir: dir, build, audit })
  } else if (!cached && prefetched && dir) {
    // 并行预取结果同样回写缓存：原同步路径在算出 audit 后 set 落盘，预取只是把计算挪到线程，
    // 跳过回写会让磁盘缓存永远为空、每轮全量重算（实测冷缓存三连 miss 已抓到）。
    // 审计器异常不回写：工具修复后同一指纹必须允许重算，不能把异常固化成缓存结论。
    if (dirKey && !audit.auditError) auditCache.set(dirKey, { build, audit })
    if (pkgKey && !audit.auditError) auditCache.set(pkgKey, { sourceDir: dir, build, audit })
  }

  const countSevs = (arr) => ({ c: arr.filter((f) => f.severity === 'CRITICAL').length, h: arr.filter((f) => f.severity === 'HIGH').length, m: arr.filter((f) => f.severity === 'MEDIUM').length })
  let findings = audit.findings || [], { c: criticalCount, h: highCount, m: mediumCount } = countSevs(findings), appliedPatches = null
  if (applyCompat && dir && !criticalCount && !highCount && ((audit.peerPatch?.length ?? 0) > 0 || (audit.compatPatch?.length ?? 0) > 0)) {
    appliedPatches = applyCompatAndPeerPatch(dir, { targetVersion: effectiveTarget, peerPatch: audit.peerPatch, compatPatch: audit.compatPatch })
    if (appliedPatches.updated) {
      try {
        audit = auditPlugin(dir, { hostInfo: platformHostInfo, targetVersion: effectiveTarget, capabilities: caps })
        findings = audit.findings || []
        ;({ c: criticalCount, h: highCount, m: mediumCount } = countSevs(findings))
      } catch {}
    }
  }

  let healthStatus = HEALTH_STATUS.HEALTHY
  const rawIssues = []
  if (!build.ok) { healthStatus = HEALTH_STATUS.BROKEN; rawIssues.push(build.reason || '未构建') }
  if (criticalCount || highCount) { healthStatus = HEALTH_STATUS.BROKEN; rawIssues.push(...findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').map((f) => f.title)) }
  else if (mediumCount || (typeof audit.overallScore === 'number' && audit.overallScore < 85)) {
    if (healthStatus !== HEALTH_STATUS.BROKEN) healthStatus = HEALTH_STATUS.WARNING
    rawIssues.push(...findings.filter((f) => f.severity === 'MEDIUM').map((f) => f.title))
  }
  if (item.state === LIFECYCLE_STATE.RUNNING && envData?.ghostHost?.verdict === GHOST_HOST_VERDICT.STALE) {
    rawIssues.push(`幽灵代际风险: ${envData.ghostHost.reason}`)
    if (healthStatus === HEALTH_STATUS.HEALTHY) healthStatus = HEALTH_STATUS.WARNING
  }
  const issues = summarizeIssues(rawIssues)

  const useProfLogs = item.installed && item.profile && item.profile !== 'workspace' && item.profile !== 'host-log' && logFailuresByProfile instanceof Map
  const scopedF = useProfLogs ? logFailuresByProfile.get(item.profile) : logFailures
  const scopedD = useProfLogs ? logFailuresByDirByProfile?.get(item.profile) : logFailuresByDir
  const hostLogHit = scopedF?.get(pkg.name || item.name) ?? scopedF?.get(item.name) ?? (dir ? scopedD?.get(realpathOf(dir)) : null) ?? null
  if (item.installed && item.state !== LIFECYCLE_STATE.DISABLED && hostLogHit) {
    const isSkipped = typeof hostLogHit === 'object' && hostLogHit.kind === 'skipped-bundle'
    const msg = typeof hostLogHit === 'string' ? hostLogHit : hostLogHit.message
    // 带上来源（哪次启动、哪个宿主版本）：同一条失败是这次启动的还是三周前的，读者一眼分得清
    const from = typeof hostLogHit === 'object' && hostLogHit.source ? `（${hostLogHit.source}）` : ''
    if (isSkipped) {
      issues.unshift(`宿主日志拦截(跳过未加载)${from}: ${msg}`)
      healthStatus = HEALTH_STATUS.BROKEN
    } else {
      issues.push(`宿主日志异常${from}: ${msg}`)
      if (healthStatus === HEALTH_STATUS.HEALTHY) healthStatus = HEALTH_STATUS.WARNING
    }
  }

  const perfIssues = findings.filter((f) => f.dimension === 'performance').map((f) => f.title)
  const cuaVerify = dir ? cuaVerifyPlanFor(pkg, envData, item.profile) : null
  return {
    ...item, name: pkg.name || item.name, version: pkg.version || '0.0.0', targetVersion: effectiveTarget,
    buildStatus: build.status, score: audit.overallScore, performanceScore: audit.scores?.performance ?? null, perfIssues,
    status: healthStatus, healthStatus,
    criticalCount, highCount, mediumCount, issues, findingsCount: findings.length,
    peerPatch: audit.peerPatch || [], compatPatch: audit.compatPatch || [],
    ...(cuaVerify ? { cuaVerifyPlan: cuaVerify } : {}),
    ...(cached?.cached ? { auditCached: true } : {}),
    ...(audit.unreadablePatch ? { unreadablePatch: audit.unreadablePatch } : {}),
    ...(audit.auditError ? { auditError: true } : {}),
    ...(audit.unloadResidual ? { unloadResidual: true } : {}), ...(audit.hostBundled ? { hostBundled: true } : {}), ...(appliedPatches ? { appliedPatches } : {}),
    // 没审过（无分数、无问题）显式打标，JSON 消费方不必自己从 score === null 反推
    ...(audit.overallScore === null && !issues.length ? { unaudited: true } : {}),
  }
}

/** 聚合重复问题文案：同条文案保留首次出现顺序，多于 1 次追加 (×N)，避免看板与 JSON 刷屏。 */
export function summarizeIssues(list) {
  const counts = new Map()
  for (const raw of list || []) {
    const s = String(raw || '').trim()
    if (!s) continue
    counts.set(s, (counts.get(s) || 0) + 1)
  }
  return [...counts.entries()].map(([msg, n]) => (n > 1 ? `${msg} (×${n})` : msg))
}

function pruneOldFleetCaches(dir, keepName) {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name !== keepName && /^fleet-audit-v\d+\.json$/.test(name)) {
        try { fs.rmSync(path.join(dir, name), { force: true }) } catch {}
      }
    }
  } catch {}
}

function createPersistentAuditCache({ hostVersion = null, desktopHostVersion = null } = {}) {
  const mem = new Map(), stats = { hits: 0, misses: 0, invalidated: 0 }
  if (process.env.DSH_PFA_NO_CACHE === '1') return { get: (k) => mem.get(k), set: (k, v) => mem.set(k, v), flush() {}, stats: { ...stats, disabled: true } }
  // v3：纳入客户端首帧性能规则（immediately/重型 inject/RPC 阻塞/eager import），不复用旧 v2 缓存。
  // v4：审计器异常不再写成 CRITICAL 缓存、asar 集合形状修复改变审计结论，不复用 v3（含 2026-12-18 假 P0 毒条目）。
  // v5：测试文件不进常设规则、宿主缺包先查插件侧可解析、spawn 垫片豁免生命周期规则、同一共享状态只记一条、
  // 开发依赖按 React 主版本判——五处都改变审计结论，不复用 v4 里按旧判据算出的分。
  // v6：standardsScore LOW 扣分封顶 20 分改变总分，且落盘时顺手清理旧 schema 缓存文件。
  const cacheDir = cacheRoot()
  const cacheName = 'fleet-audit-v6.json'
  const cacheFile = path.join(cacheDir, cacheName)
  const envStamp = `${toolStamp().tool?.version || '0'}\0${hostVersion || ''}\0${desktopHostVersion || ''}`
  let disk = { envStamp, entries: {} }, dirty = false
  const parsed = readJsonSafe(cacheFile)
  if (parsed?.envStamp === envStamp && parsed.entries && typeof parsed.entries === 'object') disk = parsed
  const dirFromKey = (k) => (k && !k.startsWith('pkg:') ? k.split('\0')[0] : null)
  const slimAudit = (a) => a && ({ overallScore: a.overallScore, scores: a.scores, findings: a.findings, peerPatch: a.peerPatch, compatPatch: a.compatPatch, ...(a.unreadablePatch ? { unreadablePatch: a.unreadablePatch } : {}), ...(a.unloadResidual ? { unloadResidual: true } : {}), ...(a.hostBundled ? { hostBundled: true } : {}) })
  return {
    stats,
    get(k) {
      if (mem.has(k)) { stats.hits++; return mem.get(k) }
      const dir = dirFromKey(k)
      const rec = dir ? disk.entries[k] : null
      if (!rec) { stats.misses++; return undefined }
      const fp = dirFingerprint(dir)
      // 指纹截断（>4000 文件，后缀 :t）时排序靠后的改动指纹不可见，读缓存等于假绿；同理指纹缺失。
      if (!fp || isTruncatedFingerprint(fp) || rec.fp !== fp) { delete disk.entries[k]; dirty = true; stats.invalidated++; return undefined }
      const val = { build: rec.build, audit: rec.audit, cached: true }
      mem.set(k, val)
      stats.hits++
      return val
    },
    set(k, v) {
      mem.set(k, v)
      const dir = dirFromKey(k)
      if (!dir) return
      const fp = dirFingerprint(dir)
      if (!fp || isTruncatedFingerprint(fp)) return
      disk.entries[k] = { fp, build: v.build, audit: slimAudit(v.audit) }
      dirty = true
    },
    flush() {
      if (!dirty) return
      try {
        const keys = Object.keys(disk.entries)
        if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete disk.entries[k]
        writeJsonAtomic(cacheFile, disk)
        pruneOldFleetCaches(cacheDir, cacheName)
      } catch {}
    },
  }
}

// 舰队审计并行池：按 (dir,target,useAsar) 去重后分发到工作线程；任一线程失败/不可用整池降级同步（结果不变，只慢）。
// 前置条件（主线程算齐才敢并行）：缓存命中判定、pkgKey 判据、platformHostInfo 与 caps 全部与同步路径同源——
// 线程只替代 auditPlugin+checkBuild 两步纯计算，applyCompat/写缓存/日志映射仍单线程串行，顺序与结果不变。
export async function prefetchFleetAudits(plan, { concurrency = 4, workerFile: workerFileOverride = null } = {}) {
  const out = new Map()
  const jobs = [...plan.entries()]
  if (!jobs.length || process.env.DSH_PFA_NO_WORKERS === '1') return out
  const workerFile = workerFileOverride || fileURLToPath(new URL('./lib/fleet-audit-worker.mjs', import.meta.url))
  const lanes = Math.min(concurrency, jobs.length)
  const cursor = { i: 0 }
  await Promise.all(Array.from({ length: lanes }, async () => {
    let worker = null
    // 每个 worker 只挂一个 error 与一个 exit 监听，统一结算在途任务。旧实现每个任务挂一次 once('error')
    // 且成功后不摘：第 11 个任务起触发 MaxListenersExceededWarning（实机冷缓存每次 4 条）；
    // 线程已死时 postMessage 是空操作，在途任务等不到回包会永久挂起。
    const inflight = { resolve: null }
    const settle = (res) => { const r = inflight.resolve; inflight.resolve = null; r?.(res) }
    try {
      worker = new Worker(workerFile)
      worker.on('error', () => settle({ ok: false, error: 'worker error', dead: true }))
      worker.on('exit', () => settle({ ok: false, error: 'worker exited', dead: true }))
      while (cursor.i < jobs.length) {
        const idx = cursor.i++
        const [key, job] = jobs[idx]
        const res = await new Promise((resolve) => {
          inflight.resolve = resolve
          const onMsg = (m) => { if (m && m.id === idx) { worker.off('message', onMsg); settle(m) } }
          worker.on('message', onMsg)
          worker.postMessage({ id: idx, dir: job.dir, hostInfo: job.hostInfo, targetVersion: job.targetVersion, capabilities: job.capabilities })
        })
        if (res && res.ok) out.set(key, { build: res.build, audit: res.audit })
        // 线程已死：本车道收工，剩余任务交回同步路径（结果不变，只慢）
        if (res?.dead) break
        // 审计失败不写 out：inspectPluginItem 走同步路径重试，保证结果与原同步一致
      }
    } catch { /* 建池失败：整池降级，调用方同步算 */ }
    finally { try { await worker?.terminate() } catch {} }
  }))
  return out
}

/** 没体检的条目（没有分数也没有问题）不算健康：四类互斥，加起来等于总数。 */
const isUnaudited = (x) => x.score === null && !x.issues.length
export function countHealth(items) {
  return {
    total: items.length,
    unaudited: items.filter(isUnaudited).length,
    healthy: items.filter((r) => r.healthStatus === HEALTH_STATUS.HEALTHY && !isUnaudited(r)).length,
    warning: items.filter((r) => r.healthStatus === HEALTH_STATUS.WARNING && !isUnaudited(r)).length,
    broken: items.filter((r) => r.healthStatus === HEALTH_STATUS.BROKEN && !isUnaudited(r)).length,
  }
}

/** 看板每行的问题栏：没有问题时按「审没审过」说实话，没审过不写「正常健康」。 */
export function boardIssueText(r) {
  return r.issues[0] || (r.score === null ? (r.hostBundled ? '未体检：宿主内置包，不在巡检范围' : '未体检') : '正常健康')
}

/** 日志来源标签：给看板上的「宿主日志异常」注明是哪次启动、哪个宿主版本，读者不用自己翻日志目录对账。 */
export function bootLabel(run) {
  if (!run?.isStartup) return run?.file ? `${run.file} 最近一次启动` : null
  if (!run.meta?.dshVersion) return `${run.file}（读不到宿主版本，未核对新旧）`
  return `启动于 ${run.meta.timestamp || run.file}，宿主 ${run.meta.dshVersion}`
}

/**
 * 宿主日志切片只留「当前这次启动」的证据，被丢弃的旧日志与条数如实返回，由看板披露。
 * 旧实现把最近 5 份日志里的失败一律挂到现装插件头上。2026-12-18 实录：11-07 到 11-22 的三份旧启动日志
 * （宿主 0.2.2-rc.1、0.2.2-rc.2、0.2.3-alpha.2，其中一次是宿主自身安装损坏、一百多个官方与第三方插件
 * 全部 import 失败）让 9 个正在正常运行的插件背上「宿主日志异常」。判据三条：
 *   1. 启动日志按 profile 只留最新一份——更早的启动已被之后的启动取代；
 *   2. 最新那份启动日志记的宿主版本与该 profile 当前宿主版本不同——旧宿主下的失败说明不了现在的宿主；
 *   3. 文件名带轮转或备份后缀（dsh-web.log.1、dsh-web.log.bak-…）的不是在写的活日志。
 * 读不到 meta（没有版本或 profile）的启动日志无法核对新旧：保留并计入 unverified，不因为读不到就丢证据。
 */
export function dropStaleLogRuns(runs, { hostVersion = null, desktopHostVersion = null } = {}) {
  const profileOf = (r) => r.meta?.profile || (/^dsh-web(?:\.|$)/.test(r.file) ? 'web' : null)
  const entriesOf = (r) => (r.failedPlugins?.length || 0) + (r.inactiveEntries?.length || 0) + (r.skippedBundles?.length || 0)
  const bootAt = (r) => Date.parse(r.meta?.timestamp || '') || r.mtimeMs || 0
  const newest = new Map()
  for (const r of runs) {
    if (!r.isStartup) continue
    const prof = profileOf(r)
    if (prof && (!newest.has(prof) || bootAt(r) > bootAt(newest.get(prof)))) newest.set(prof, r)
  }
  const kept = [], stale = []
  let unverified = 0
  for (const r of runs) {
    const prof = profileOf(r)
    let reason = null
    if (!r.isStartup) {
      if (/\.log\.[^.].*$/.test(r.file)) reason = '轮转或备份日志，不是在写的活日志'
    } else if (!r.meta?.dshVersion || !prof) unverified++
    else {
      const current = prof.includes('desktop') ? desktopHostVersion : hostVersion
      if (newest.get(prof) !== r) reason = '同一 profile 已有更新的启动日志'
      else if (current && r.meta.dshVersion !== current) reason = `启动时宿主 ${r.meta.dshVersion}，当前宿主 ${current}`
    }
    if (reason) stale.push({ file: r.file, profile: prof, hostVersion: r.meta?.dshVersion ?? null, entries: entriesOf(r), reason })
    else kept.push(r)
  }
  return { kept, stale, unverified }
}

export async function runFleetSweep(argv = process.argv.slice(2)) {
  const startedAt = Date.now(), args = parseArgs(argv)
  const envData = probeEnvironment(process.cwd(), { skipTsconfig: true, skipActivation: true })
  const hostInfo = envData.globalDsh, targetVer = args.target || hostInfo?.version || '0.2.1'
  const scanInstalled = args.installed || (!args.workspaceOnly && args.dirs.length === 0), scanWorkspace = !args.installed
  const rawList = discoverAllPlugins(args.dirs, { scanInstalled, scanWorkspace, envData, includeOfficial: args.includeOfficial })
  const asarPackages = listAsarDshPackages()
  const logFailures = new Map(), logFailuresByProfile = new Map(), logFailuresByDir = new Map(), logFailuresByDirByProfile = new Map()
  let hostLogScanError = null, hostLogStale = null

  if (scanInstalled) {
    let diagRuns = []
    try {
      hostLogStale = dropStaleLogRuns(diagnoseLogs({ limit: 5, pattern: '^(?:startup-|dsh-web)' }).runs || [], { hostVersion: hostInfo?.version, desktopHostVersion: envData?.desktopApp?.hostVersion })
      diagRuns = hostLogStale.kept
      const addF = (map, k, err) => { if (k && !map.has(k)) map.set(k, err) }
      for (const r of diagRuns) {
        const prof = r.meta?.profile || (/^dsh-web(?:\.|$)/.test(r.file) ? 'web' : null)
        const pf = prof ? (logFailuresByProfile.get(prof) || (logFailuresByProfile.set(prof, new Map()), logFailuresByProfile.get(prof))) : null
        const source = bootLabel(r)
        for (const fp of r.failedPlugins || []) { const hit = { message: fp.error || '启动失败', source }; addF(logFailures, fp.package || fp.plugin, hit); if (pf) addF(pf, fp.package || fp.plugin, hit) }
        for (const sb of r.skippedBundles || []) {
          const hit = { kind: 'skipped-bundle', message: sb.error || '版本不兼容被宿主跳过', source }
          for (const k of new Set([sb.package, sb.bundle].filter(Boolean))) { addF(logFailures, k, hit); if (pf) addF(pf, k, hit) }
        }
        for (const ie of r.inactiveEntries || []) { const hit = { message: ie.error || '未激活', source }; addF(logFailures, ie.package, hit); if (pf) addF(pf, ie.package, hit) }
      }
    } catch (err) {
      // 宿主日志关联整块抛错时，旧实现把四个 Map 留空，等于宣称「宿主日志里没有任何失败」。
      // 现在如实记下错误，由报告披露，不让读不到伪装成健康。
      hostLogScanError = String(err?.message || err)
    }
    const dshHome = envData?.dshDir || process.env.DSH_PFA_DSH_HOME || path.join(os.homedir(), '.dsh')
    const logProfs = [...new Set((envData.installedPlugins || []).map((g) => g.profile).filter(Boolean))]
    for (const [k, err] of logFailures) {
      for (const prof of logProfs.length ? logProfs : [null]) { const d = resolveInstalledPluginDir(k, prof, dshHome); if (d) { logFailuresByDir.set(realpathOf(d), err); break } }
    }
    for (const [prof, failures] of logFailuresByProfile) {
      const byDir = new Map()
      for (const [k, err] of failures) { const d = resolveInstalledPluginDir(k, prof, dshHome); if (d) byDir.set(realpathOf(d), err) }
      logFailuresByDirByProfile.set(prof, byDir)
    }
    rawList.push(...discoverHostLogOnlyPlugins(diagRuns, rawList, { dshHome, profiles: logProfs, includeOfficial: args.includeOfficial }))
  }

  let hostScopePackages = null
  if (hostInfo?.location) try { hostScopePackages = new Set(fs.readdirSync(path.join(hostInfo.location, 'node_modules', '@deepseek-ai'))) } catch {}
  const auditCache = createPersistentAuditCache({ hostVersion: hostInfo?.version, desktopHostVersion: envData?.desktopApp?.hostVersion })
  // 并行预取：先在主线程按同步判据算好每项的 (dirKey,pkgKey,cached,effectiveTarget,platformHostInfo,caps)，
  // 未命中缓存且有 dir 的纯审计任务去重后分发工作线程；applyCompat 需落盘后复审，保持串行同步路径。
  let prefetched = new Map()
  if (!args.applyCompat) {
    const plan = new Map()
    for (const rawItem of rawList) {
      const item = typeof rawItem === 'string' ? { name: path.basename(rawItem), dir: rawItem, platform: 'core', installed: false } : rawItem
      const dir = item.dir
      if (!dir) continue
      const pkgProbe = probePackageJson(dir)
      const pkg = pkgProbe.pkg || { name: item.name, version: '0.0.0' }
      const appHostVer = envData?.desktopApp?.hostVersion || null
      const platformTarget = item.platform === 'app' && appHostVer ? appHostVer : null
      const effectiveTarget = platformTarget || targetVer || hostInfo?.version || null
      const useAsar = item.platform === 'app' && Boolean(asarPackages)
      const dirKey = `${dir}\0${effectiveTarget || ''}\0${useAsar ? 'asar' : 'npm'}`
      const pkgKey = item.installed && pkg.name && pkg.version && pkg.version !== '0.0.0' ? `pkg:${pkg.name}@${pkg.version}\0${effectiveTarget || ''}\0${useAsar ? 'asar' : 'npm'}` : null
      if (cachedAuditFor(auditCache, { dir, dirKey, pkgKey })) continue
      // 清单缺失/非法是确定性插件问题，工作线程内 auditPlugin 必抛错再回退；留主线程直接归因，不占线程往返。
      if (pkgProbe.status !== PKG_PROBE_STATUS.OK) continue
      if (plan.has(dirKey)) continue
      let platformHostInfo = platformTarget && hostInfo ? { ...hostInfo, version: platformTarget } : hostInfo
      if (useAsar && platformHostInfo) platformHostInfo = { ...platformHostInfo, asarPackages: [...asarPackages] }
      const caps = item.platform === 'app' ? envData?.desktopCapabilities : envData?.hostCapabilities
      plan.set(dirKey, { dir, hostInfo: platformHostInfo, targetVersion: effectiveTarget, capabilities: caps || null })
    }
    prefetched = await prefetchFleetAudits(plan)
  }
  let items = rawList.map((item) => {
    const norm = typeof item === 'string' ? { name: path.basename(item), dir: item, platform: 'core', installed: false } : item
    const appHostVer = envData?.desktopApp?.hostVersion || null
    const platformTarget = norm.platform === 'app' && appHostVer ? appHostVer : null
    const effectiveTarget = platformTarget || targetVer || hostInfo?.version || null
    const useAsar = norm.platform === 'app' && Boolean(asarPackages)
    const dirKey = norm.dir ? `${norm.dir}\0${effectiveTarget || ''}\0${useAsar ? 'asar' : 'npm'}` : null
    return inspectPluginItem(item, { hostInfo, targetVersion: targetVer, envData, applyCompat: args.applyCompat, auditCache, asarPackages, hostScopePackages, logFailures, logFailuresByDir, logFailuresByProfile, logFailuresByDirByProfile, prefetched: dirKey ? prefetched.get(dirKey) || null : null })
  })
  auditCache.flush()

  if (args.profile) items = items.filter((x) => x.profile === args.profile)
  if (args.filterWeb) items = items.filter((x) => x.platform === 'web')
  if (args.filterApp) items = items.filter((x) => x.platform === 'app')
  if (args.filterRunning) items = items.filter((x) => x.state === LIFECYCLE_STATE.RUNNING)
  if (args.filterDisabled) items = items.filter((x) => x.state === LIFECYCLE_STATE.DISABLED)
  if (args.workspaceOnly) items = items.filter((x) => x.sourceType === 'WORKSPACE')
  if (args.dedupe) {
    const rank = { [LIFECYCLE_STATE.RUNNING]: 4, [LIFECYCLE_STATE.ENABLED]: 3, [LIFECYCLE_STATE.WORKSPACE]: 2, [LIFECYCLE_STATE.DISABLED]: 1 }
    const merged = new Map()
    for (const item of items) {
      const key = item.dir ? realpathOf(item.dir) : `${item.name}::${item.platform}`, ex = merged.get(key)
      if (!ex) merged.set(key, { ...item, profiles: item.profile ? [item.profile] : [] })
      else {
        if (item.profile && !ex.profiles.includes(item.profile)) ex.profiles.push(item.profile)
        if ((rank[item.state] ?? 0) > (rank[ex.state] ?? 0)) merged.set(key, { ...item, profiles: ex.profiles })
      }
    }
    items = [...merged.values()]
  }

  // 没体检的条目单独计数、不计入健康：宿主内置包没有目录可审，以前在看板上显示「正常健康」并算进健康数——没审过不等于健康
  const counts = countHealth(items)
  const { total, healthy, warning, broken, unaudited } = counts
  const byPlatform = { web: items.filter((x) => x.platform === 'web'), app: items.filter((x) => x.platform === 'app'), core: items.filter((x) => x.platform === 'core') }
  const byState = { running: items.filter((x) => x.state === LIFECYCLE_STATE.RUNNING), enabled: items.filter((x) => x.state === LIFECYCLE_STATE.ENABLED), disabled: items.filter((x) => x.state === LIFECYCLE_STATE.DISABLED), workspace: items.filter((x) => x.sourceType === 'WORKSPACE') }
  const performanceRanking = items
    .filter((x) => typeof x.performanceScore === 'number' && x.performanceScore < 100)
    .sort((a, b) => a.performanceScore - b.performanceScore || (b.perfIssues?.length || 0) - (a.perfIssues?.length || 0))
    .map((x) => ({ name: x.name, profile: x.profile ?? null, performanceScore: x.performanceScore, perfIssues: x.perfIssues || [] }))
  const summary = {
    total, healthy, warning, broken, unaudited, hostVersion: hostInfo?.version || null, targetVersion: targetVer,
    desktopHostVersion: envData?.desktopApp?.hostVersion || null, targetVersionByPlatform: { app: envData?.desktopApp?.hostVersion || targetVer, web: targetVer },
    activeHostProcesses: (envData.runningProcesses || []).length,
    hostLogScanError,
    ...(hostLogStale ? { hostLogStale: { droppedRuns: hostLogStale.stale, droppedEntries: hostLogStale.stale.reduce((s, r) => s + r.entries, 0), unverifiedRuns: hostLogStale.unverified } } : {}),
    cuaReadiness: envData?.cua?.verdict || 'unknown',
    cua: envData?.cua ? { verdict: envData.cua.verdict, supportedOs: envData.cua.supportedOs, hostReady: envData.cua.hostReady, cuaDefaultEnabled: envData.cua.cuaDefaultEnabled, uiCuaEnabled: envData.cua.uiCuaEnabled, uiCuaDisabled: envData.cua.uiCuaDisabled, cuaMcpProfile: envData.cua.cuaMcpProfile } : null,
    cache: auditCache.stats || null,
    byPlatform: { webCount: byPlatform.web.length, appCount: byPlatform.app.length, coreCount: byPlatform.core.length },
    byState: { runningCount: byState.running.length, enabledCount: byState.enabled.length, disabledCount: byState.disabled.length, workspaceCount: byState.workspace.length },
    performanceRanking,
    plugins: items,
  }

  const prReadyList = [], prBlockedList = [], upstreamUpdatableList = []
  if (args.prReady) {
    const dirs = [...new Set(items.filter((i) => i.healthStatus !== HEALTH_STATUS.HEALTHY && i.dir).map((i) => i.dir))]
    const cache = new Map()
    await Promise.all(dirs.map(async (d) => cache.set(d, await checkPrBaselineAsync(d, { offline: args.offline, checkNpm: !args.offline }))))
    for (const item of items) {
      if (item.healthStatus === HEALTH_STATUS.HEALTHY || !item.dir) continue
      const b = (item.prBaseline = cache.get(item.dir))
      if (b.ready) prReadyList.push(item)
      else if (b.upstreamUpdated) upstreamUpdatableList.push(item)
      else if (b.status !== PR_BASELINE_STATES.NO_REMOTE) prBlockedList.push(item)
    }
    summary.prReadyCount = prReadyList.length
    summary.upstreamUpdatableCount = upstreamUpdatableList.length
    summary.prReadyPlugins = prReadyList.map((p) => ({ name: p.name, version: p.version, dir: p.dir, remote: p.prBaseline.remote }))
    summary.upstreamUpdatablePlugins = upstreamUpdatableList.map((p) => ({ name: p.name, version: p.version, dir: p.dir, status: p.prBaseline.status, npmVersion: p.prBaseline.npmVersion ?? null, reason: p.prBaseline.reason, action: p.prBaseline.action }))
    summary.prBlockedPlugins = prBlockedList.map((p) => ({ name: p.name, version: p.version, dir: p.dir, status: p.prBaseline.status, reason: p.prBaseline.reason }))
  }

  writeRunLog({
    kind: RUN_KIND.FLEET, time: new Date().toISOString(), durationMs: Date.now() - startedAt, subject: 'fleet', ...toolStamp(),
    host: { version: summary.hostVersion },
    fleet: {
      counts: { total, healthy, warning, broken, ...(unaudited ? { unaudited } : {}) },
      scope: { workspace: scanWorkspace, installed: scanInstalled, profile: args.profile ?? null, dedupe: Boolean(args.dedupe), applyCompat: Boolean(args.applyCompat), prReady: Boolean(args.prReady) },
      byPlatform: summary.byPlatform, byState: summary.byState, targetVersion: targetVer, desktopHostVersion: summary.desktopHostVersion,
      broken: items.filter((i) => i.healthStatus === HEALTH_STATUS.BROKEN).map((i) => ({ name: i.name, version: i.version, dir: i.dir, profile: i.profile, issues: i.issues.slice(0, 2) })),
      unbuilt: items.filter((i) => i.buildStatus === BUILD_STATUS.UNBUILT).map((i) => i.name),
    },
  })

  if (args.json) { printJson(summary); process.exitCode = broken > 0 || (args.strict && warning > 0) ? 2 : 0; return }

  const healthLabel = (s) => (s === HEALTH_STATUS.HEALTHY ? '健康' : s === HEALTH_STATUS.WARNING ? '警告' : '高危')
  process.stdout.write(`\n=== DSH 插件集群治理看板 (目标宿主: ${targetVer} | 全局 DSH: ${hostInfo?.version || '未知'} | 幽灵代际: ${envData.ghostHost?.verdict || 'unknown'}) ===\n`)
  // 自明性三条：名称列按最长名称取宽、不截断（旧实现切到 26 字符，dsh-client-ui-task-board 与
  // dsh-client-ui-task-board-github 在看板上都成了 @linxin666/dsh-client-ui-t）；问题文本只在终端里按屏宽截且带「…」标记，重定向给
  // 代理读时给全文；同名多行（装在多个 profile 或多份拷贝）时平台列补 profile，读者分得清哪行是哪份。
  const tty = Boolean(process.stdout.isTTY && process.stdout.columns > 0)
  const nameWidth = Math.max(28, ...items.map((r) => r.name.length))
  const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`)
  // 同名多行时补 profile：默认 profile（web、desktop）与平台同名不必重复写，只有非默认 profile 或
  // 同平台出现多份（desktop 与 desktop-diag2）才写成「平台:profile」
  const whereOf = (r, list, dup) => {
    if (!dup) return r.platform
    const samePlatform = list.some((o) => o !== r && o.name === r.name && o.platform === r.platform)
    return r.profile && (samePlatform || (r.profile !== 'web' && r.profile !== 'desktop')) ? `${r.platform}:${r.profile}` : r.platform
  }
  const printSection = (title, list) => {
    if (!list.length) return
    process.stdout.write(`\n┌─ ${title} (${list.length})\n`)
    const count = new Map()
    for (const r of list) count.set(r.name, (count.get(r.name) || 0) + 1)
    const wheres = list.map((r) => whereOf(r, list, count.get(r.name) > 1))
    const whereWidth = Math.max(6, ...wheres.map((w) => w.length))
    let i = 0
    for (const r of list) {
      const score = (r.score === null ? 'n/a' : `${r.score}/100`).padEnd(7)
      const issue = boardIssueText(r)
      const where = wheres[i++]
      const used = `│ ${''.padEnd(nameWidth)} ${''.padEnd(whereWidth)} ${''.padEnd(12)} ${''.padEnd(8)} ${score} `.length
      process.stdout.write(`│ ${r.name.padEnd(nameWidth)} ${where.padEnd(whereWidth)} ${(r.state + '/' + healthLabel(r.healthStatus)).padEnd(12)} ${r.buildStatus.padEnd(8)} ${score} ${tty ? cut(issue, Math.max(24, process.stdout.columns - used)) : issue}\n`)
    }
  }
  printSection('一、运行中 (RUNNING)', byState.running)
  printSection('二、工作区源码 (WORKSPACE)', byState.workspace)
  printSection('三、已安装 Web', byPlatform.web.filter((x) => x.sourceType !== 'WORKSPACE'))
  printSection('四、已安装 Desktop (APP)', byPlatform.app.filter((x) => x.sourceType !== 'WORKSPACE'))
  printSection('五、已禁用 (DISABLED)', byState.disabled)
  process.stdout.write(`\n【统计】共 ${total} | 健康: ${healthy} | 需优化: ${warning} | 高危: ${broken}${unaudited ? ` | 未体检: ${unaudited}（没有可审目录，不计入健康）` : ''}\n`)
  if (summary.hostLogStale?.droppedRuns.length) {
    const s = summary.hostLogStale
    process.stdout.write(`【宿主日志】已忽略 ${s.droppedRuns.length} 份旧日志的 ${s.droppedEntries} 条记录（不挂到现装插件上）：\n`)
    for (const r of s.droppedRuns) process.stdout.write(`  - ${r.file}：${r.entries} 条，${r.reason}\n`)
  }
  if (performanceRanking.length) {
    const plugins = new Set(performanceRanking.map((p) => p.name)).size
    process.stdout.write(`【启动与性能告警 Top】共 ${performanceRanking.length} 条（${plugins} 个插件，按 profile 或安装位置分行）存在启动/性能扣分：\n`)
    for (const p of performanceRanking.slice(0, 8)) {
      process.stdout.write(`  - ${p.name.padEnd(Math.max(28, ...performanceRanking.map((x) => x.name.length)))} [${p.profile ?? 'workspace'}] perf=${String(p.performanceScore).padStart(3)}/100  ${p.perfIssues[0] || ''}\n`)
    }
  }
  if (args.prReady) {
    process.stdout.write(`【PR 基线】可建分支: ${prReadyList.length} | 上游已更新: ${upstreamUpdatableList.length} | 被拦截: ${prBlockedList.length}\n`)
  }
  process.exit(broken > 0 || (args.strict && warning > 0) ? 2 : 0)
}

if (isMainEntry(import.meta.url)) runFleetSweep()
