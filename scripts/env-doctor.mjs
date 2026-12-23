#!/usr/bin/env node
// env-doctor.mjs —— 探测本机 DSH 环境、覆盖层、共享农场、幽灵宿主、tsconfig 假绿与启用就绪度。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitChildEnv } from './lib/proc-env.mjs'
import { printJson, isDshPackage, isPluginForm, parseVersion, compareVersions, satisfiesRange, peerFloor, maskSource, CODE, resolveEntryFile, pickExistingEntry } from './lib/scanner.mjs'
import { diagnoseClientHalf, isDeliberateRosterInsert, stripYamlConfigBlocks } from './lib/client-graph.mjs'
import { probeDesktopApp } from './lib/desktop-app.mjs'
import { probeHostCapabilities } from './lib/host-capabilities.mjs'
import { CHECK_VERDICT } from './lib/run-states.mjs'
import { findGlobalDsh, resolveDshCliVersion, readPackageJson, candidateGlobalRoots } from './lib/host-discovery.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { parseCliFlags } from './lib/usage.mjs'
import { RETIRED_PACKAGES } from './lib/upstream-packages.mjs'
import { writeRunLog, toolStamp, RUN_KIND } from './lib/runlog.mjs'

export { resolveEntryFile, pickExistingEntry, findGlobalDsh, candidateGlobalRoots }

const HOME = os.homedir()
const dshDir = () => process.env.DSH_PFA_DSH_HOME || path.join(HOME, '.dsh')
const SERVICE_SIGNATURES = [{ name: 'sessionQuery', pattern: /dsh-session-query/ }, { name: 'sessions', pattern: /dsh-session-store|\bsessions\b/ }, { name: 'llm', pattern: /dsh-llm/ }, { name: 'tools', pattern: /dsh-tool|\btools\b/ }, { name: 'webServer', pattern: /web|server/ }]
const TSCONFIG_SKIP = new Set(['node_modules', 'dist', 'lib', 'coverage', '.git', '.trash', 'tmp'])

let globalPkgCache = null
function findGlobalPackageVersion(name) {
  if (!globalPkgCache) {
    globalPkgCache = new Map()
    for (const root of candidateGlobalRoots()) {
      const dir = path.join(root, '@deepseek-ai')
      if (!fs.existsSync(dir)) continue
      for (const sub of fs.readdirSync(dir)) {
        const pkg = readPackageJson(path.join(dir, sub))
        if (pkg?.version) globalPkgCache.set(`@deepseek-ai/${sub}`, pkg.version)
      }
    }
  }
  return globalPkgCache.get(name)
}

function listProfiles() {
  const dir = path.join(dshDir(), 'profiles')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => e.name)
}

export function scanOverlay(profile, hostVersion, { isDesktop = false, skipGlobalSibling = false } = {}) {
  const nm = path.join(dshDir(), 'profiles', profile, 'node_modules', '@deepseek-ai')
  if (!fs.existsSync(nm)) return []
  let overlayText = ''
  try { overlayText = fs.readFileSync(path.join(dshDir(), 'profiles', profile, 'cordis.patch.yml'), 'utf8') } catch {}
  const findings = []
  for (const name of fs.readdirSync(nm)) {
    const dir = path.join(nm, name), pkg = readPackageJson(dir)
    if (!pkg?.version) continue
    const fullName = `@deepseek-ai/${name}`, reasons = []
    let severity = null
    if (RETIRED_PACKAGES.has(fullName)) {
      if (overlayText && isDeliberateRosterInsert(overlayText, fullName)) { reasons.push('上游宿主已移除该包，但 overlay 有显式补挂行（兼容垫片，有意保留）'); severity = 'info' }
      else { reasons.push('上游宿主已移除该包，留在覆盖层会导致运行时装载冲突'); severity = 'critical' }
    }
    if (!skipGlobalSibling) {
      const sibling = findGlobalPackageVersion(fullName)
      if (sibling && compareVersions(pkg.version, sibling) !== 0) {
        reasons.push(`覆盖层版本 (${pkg.version}) 与全局宿主所带版本 (${sibling}) 不一致，优先解析会引发接口破坏`)
        severity = 'critical'
      }
    }
    if (hostVersion && (fullName.startsWith('@deepseek-ai/dsh') || fullName.startsWith('@deepseek-ai/cordis'))) {
      const pv = parseVersion(pkg.version), gv = parseVersion(hostVersion)
      if (pv.major !== gv.major || pv.minor !== gv.minor) {
        const hostLabel = isDesktop ? '桌面 APP 宿主版本' : '全局宿主版本'
        reasons.push(`DSH 套件子包版本 (${pkg.version}) 与${hostLabel} (${hostVersion}) 跨 minor 脱节`)
        severity = severity || 'high'
      }
    }
    if (reasons.length) findings.push({ profile, package: fullName, version: pkg.version, severity, reasons, path: dir })
  }
  return findings
}

export function scanSharedFarm({ farmDir = null, hostRoots = null } = {}) {
  const dir = farmDir ?? path.join(dshDir(), 'profiles', 'node_modules')
  const hostPrefixes = (hostRoots ?? candidateGlobalRoots()).map((r) => path.join(r, '@deepseek-ai'))
  const result = { farmDir: dir, symlinkCount: 0, brokenCount: 0, hostBackedBroken: 0, findings: [] }
  if (!fs.existsSync(dir)) return result
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return result }
  const links = []
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    if (e.name.startsWith('@')) {
      try { for (const sub of fs.readdirSync(path.join(dir, e.name), { withFileTypes: true })) if (!sub.name.startsWith('.')) links.push({ name: `${e.name}/${sub.name}`, linkPath: path.join(dir, e.name, sub.name) }) } catch {}
    } else links.push({ name: e.name, linkPath: path.join(dir, e.name) })
  }
  for (const { name, linkPath } of links) {
    let stat
    try { stat = fs.lstatSync(linkPath) } catch { continue }
    if (!stat.isSymbolicLink()) continue
    result.symlinkCount++
    let raw
    try { raw = fs.readlinkSync(linkPath) } catch { continue }
    const target = path.isAbsolute(raw) ? raw : path.resolve(path.dirname(linkPath), raw)
    if (fs.existsSync(target)) continue
    const hostBacked = hostPrefixes.some((p) => target === p || target.startsWith(p + path.sep))
    result.brokenCount++
    if (hostBacked) result.hostBackedBroken++
    result.findings.push({
      package: name, target, hostBacked, severity: hostBacked ? 'critical' : 'info', path: linkPath,
      reasons: hostBacked ? `软链指向宿主安装树下的 ${name}，该位置已不存在（宿主升级后包被移除）；消费它的插件会以 ERR_MODULE_NOT_FOUND 失败` : `软链目标已不存在（${target}）；不属宿主安装树，但消费方仍会失败`,
    })
  }
  return result
}

export function parsePatchEntries(text) {
  const entries = []
  for (const block of stripYamlConfigBlocks(text).split(/(?=^\s*-\s)/m)) {
    const live = block.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    if (!/^\s*-\s/.test(live)) continue
    const hdr = live.split('\n').slice(0, 6).join('\n')
    const parts = [...new Set([hdr.match(/name:\s*['"]?([\w@/.-]+)['"]?/)?.[1], hdr.match(/id:\s*['"]?([\w@/.-]+)['"]?/)?.[1], hdr.match(/^\s*-\s*insert:\s*['"]?([\w@/.-]+)['"]?/m)?.[1]].filter(Boolean))]
    if (!parts.length) continue
    if (/^\s*disabled:\s*true\b/m.test(live)) parts.push('disabled: true')
    entries.push(`- ${parts.join(' ')}`)
  }
  return entries
}

function readGlobalPatchLayer() {
  const file = path.join(dshDir(), 'cordis.patch.yml')
  if (!fs.existsSync(file)) return { file: null, entries: [], text: '' }
  try { const text = fs.readFileSync(file, 'utf8'); return { file, entries: parsePatchEntries(text), text } }
  catch { return { file, entries: [], text: '' } }
}

// DSH 内置 profile 壳层 bundle：不计为用户安装的第三方插件条目。
export const PROFILE_BASE_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-desktop-host',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-ai/dsh-cua-mcp',
  '@deepseek-harness-tui/dsh-tui',
])

export function readProfileBundles(profileDir) {
  const pkg = readPackageJson(profileDir)
  const bundles = pkg?.dsh?.profile?.bundles
  if (!Array.isArray(bundles)) return []
  return [...new Set(bundles.filter((b) => typeof b === 'string' && b.trim() && !PROFILE_BASE_BUNDLES.has(b)))]
}

export function listInstalledPlugins() {
  const global = readGlobalPatchLayer()
  return listProfiles().map((profile) => {
    const profileDir = path.join(dshDir(), 'profiles', profile)
    const patchFile = path.join(profileDir, 'cordis.patch.yml')
    const local = fs.existsSync(patchFile) ? parsePatchEntries(fs.readFileSync(patchFile, 'utf8')) : []
    const bundleEntries = readProfileBundles(profileDir)
    return { profile, patchFile, globalPatchFile: global.file, globalPatchEntries: global.entries, patchEntries: [...global.entries, ...local], bundleEntries }
  })
}

export function extractInjects(root, entryFile) {
  for (const file of [entryFile, 'src/index.ts', 'src/index.js', 'src/index.mjs'].map((f) => path.join(root, f))) {
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, 'utf8'), mask = maskSource(text)
    for (const m of text.matchAll(/inject\s*=\s*\[([^\]]*)\]/g)) {
      if (mask[m.index] !== CODE) continue
      const list = m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean)
      if (list.length) return list
    }
  }
  return []
}

function isDisabledInPatch(text, pkgName) {
  if (!text) return false
  const re = new RegExp(`name:\\s*['"]?${pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?`)
  return text.split(/(?=^\s*-\s)/m).some((b) => re.test(b) && /disabled:\s*true/.test(b))
}

export function diagnoseActivation(targetDir, installedPlugins) {
  const root = path.resolve(targetDir), pkg = readPackageJson(targetDir)
  if (!pkg) return { checked: false, reason: '目标目录没有 package.json' }
  if (!isPluginForm(pkg)) return { checked: false, verdict: 'N/A', reason: '目标不是 DSH 插件形态（无 @deepseek-ai/* 依赖、无 dsh.client），启用就绪检查不适用' }
  const entryFile = pickExistingEntry(root, pkg, resolveEntryFile(pkg))
  const entryReady = fs.existsSync(path.join(root, entryFile))
  const injects = extractInjects(root, entryFile)
  const perProfile = installedPlugins.map(({ profile, patchFile, patchEntries = [], bundleEntries = [], globalPatchFile }) => {
    const texts = [patchFile, globalPatchFile].filter(Boolean).map((f) => { try { return fs.readFileSync(f, 'utf8') } catch { return null } })
    const inPatch = patchEntries.some((e) => e.includes(pkg.name))
    const inBundle = Array.isArray(bundleEntries) && bundleEntries.includes(pkg.name)
    return { profile, registered: inPatch || inBundle, ...(inBundle ? { mountedByBundle: true } : {}), disabled: texts.some((t) => t !== null && isDisabledInPatch(t, pkg.name)), patchTexts: texts.filter((t) => t !== null) }
  })
  const pendingRisks = [], unreadableProfiles = []
  if (injects.length) {
    for (const { profile, registered, disabled, patchTexts } of perProfile) {
      if (!registered || disabled) continue
      let patchText = patchTexts.join('\n')
      if (!patchText) {
        try { patchText = fs.readFileSync(path.join(dshDir(), 'profiles', profile, 'cordis.patch.yml'), 'utf8') }
        // 读不到补丁文本不能断言「这个 profile 没有提供方」：旧实现把读失败当空串，
        // 于是每个带签名的强制注入都被报成缺提供方，verdict 被假阳性拉到 WARN。
        catch { unreadableProfiles.push(profile); continue }
      }
      // 插件自己的条目不能算它所注入服务的提供方：签名是宽匹配（\bsessions\b、\btools\b、web|server），
      // 名字里带 sessions / tools / web 的插件会被自己的条目喂成「已有提供方」，风险被静默漏掉。
      const others = patchText.split(/(?=^\s*-\s)/m).filter((b) => !b.includes(pkg.name)).join('\n')
      const avail = new Set(SERVICE_SIGNATURES.filter((s) => s.pattern.test(others)).map((s) => s.name))
      for (const inj of injects) {
        if (SERVICE_SIGNATURES.some((s) => s.name === inj) && !avail.has(inj)) {
          pendingRisks.push({ profile, service: inj, reason: `插件声明强制注入 "${inj}"，但该 profile 的组合里没有它的提供方特征`, solution: `确认宿主确实提供该服务，或改用弱依赖 ctx.get('${inj}') 探测降级` })
        }
      }
    }
  }
  const verdict = !entryReady ? 'ERROR' : (pendingRisks.length || perProfile.every((p) => !p.registered)) ? 'WARN' : 'OK'
  return { checked: true, package: pkg.name, entry: { file: entryFile, ready: entryReady }, injects, perProfile: perProfile.map(({ patchTexts, ...rest }) => rest), pendingRisks, unreadableProfiles, verdict }
}

export function parseEtimeSeconds(etime) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(etime || '').trim())
  return m ? Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null
}

export function judgeGhostHost({ processes = [], diskTimeMs = null, toleranceSeconds = 120 } = {}) {
  const res = (verdict, reason, extra = {}) => ({ verdict, reason, toleranceSeconds, ...extra })
  if (!processes.length) return res('no-running-host', '没有检测到运行中的 DSH CLI 宿主进程')
  if (!Number.isFinite(diskTimeMs)) return res('unknown', '磁盘侧没有可用的变更时间，无法判断进程代际')
  const stale = processes.filter((p) => Number.isFinite(p.startedAtMs) && p.startedAtMs < diskTimeMs - toleranceSeconds * 1000)
  const unresolved = processes.filter((p) => !Number.isFinite(p.startedAtMs))
  if (stale.length) return res('stale', `磁盘在进程启动后变更过：${stale.map((p) => `pid ${p.pid}`).join('、')} 仍在跑旧代码，重启宿主才生效`, { stale })
  if (unresolved.length === processes.length) return res('unknown', '进程启动时间无法解析（ps etime 格式不符）', { unresolved })
  return res('ok', '运行中进程的启动时间都晚于磁盘变更时间')
}

const statTimeMs = (file) => { try { const st = fs.statSync(file); return st.birthtimeMs || st.ctimeMs || st.mtimeMs } catch { return null } }
export const isHarnessCheckout = (root) => Boolean(root && path.resolve(root) !== path.resolve(HOME) && fs.existsSync(path.join(root, 'packages')) && fs.existsSync(path.join(root, 'pnpm-workspace.yaml')))

function hasAncestorGit(dir) {
  let cur = path.resolve(dir)
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, '.git'))) return true
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

function gitCheckoutInfo(dir) {
  if (!hasAncestorGit(dir)) return null
  try {
    const opts = { env: gitChildEnv().env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], opts).trim()
    if (!isHarnessCheckout(root)) return null
    const commit = execFileSync('git', ['-C', root, 'log', '-1', '--format=%cI'], opts).trim()
    const dirty = execFileSync('git', ['-C', root, 'status', '--porcelain'], opts).trim() !== ''
    return { root, commitTimeMs: Date.parse(commit), dirty }
  } catch { return null }
}

export function probeDiskChangeTime(hostInfo = findGlobalDsh()) {
  if (!hostInfo?.location) return { diskTimeMs: null, source: null, location: null, git: null }
  const cands = []
  const dirTime = statTimeMs(hostInfo.location), pkgTime = statTimeMs(path.join(hostInfo.location, 'package.json'))
  if (Number.isFinite(dirTime)) cands.push({ ms: dirTime, source: '安装目录时间' })
  if (Number.isFinite(pkgTime)) cands.push({ ms: pkgTime, source: 'package.json 时间' })
  const git = gitCheckoutInfo(hostInfo.location)
  if (git && Number.isFinite(git.commitTimeMs)) {
    cands.push({ ms: git.commitTimeMs, source: `git 最后提交${git.dirty ? '（工作树有未提交改动）' : ''}` })
    if (git.dirty && Number.isFinite(dirTime)) cands.push({ ms: dirTime, source: 'git 工作树目录 mtime' })
  }
  const best = cands.sort((a, b) => b.ms - a.ms)[0] || null
  return { diskTimeMs: best?.ms ?? null, source: best?.source ?? null, location: hostInfo.location, git }
}

export function pickHostProcesses(processes = [], now = Date.now()) {
  return processes
    .filter((p) => !/--type=/.test(p.command || '') && (/\bdsh\s+(?:web|serve|desktop)\b/.test(p.command || '') || /@deepseek-ai\/dsh\/bin\//.test(p.command || '')))
    .map((p) => { const s = parseEtimeSeconds(p.elapsed); return { ...p, startedAtMs: Number.isFinite(s) ? now - s * 1000 : null } })
}

export function checkGhostHost(hostInfo, runningProcesses = [], { platform = process.platform, now = Date.now() } = {}) {
  const disk = probeDiskChangeTime(hostInfo)
  const base = { checked: true, platform, disk, host: hostInfo ? { version: hostInfo.version, location: hostInfo.location, source: hostInfo.source } : null }
  if (platform === 'win32') return { ...base, verdict: 'unknown', reason: 'Windows 没有 ps etime，进程代际无法判定；升级后重启宿主再验证', toleranceSeconds: 120 }
  return { ...base, ...judgeGhostHost({ processes: pickHostProcesses(runningProcesses, now), diskTimeMs: disk.diskTimeMs }) }
}

export function parseJsonc(text) {
  let out = '', inStr = false, q = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1]
    if (inStr) { out += c; if (c === '\\') { out += n ?? ''; i++ } else if (c === q) inStr = false }
    else if (c === '"' || c === "'") { inStr = true; q = c; out += c }
    else if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n' }
    else if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++ }
    else out += c
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, '$1'))
}

function collectTsconfigs(root) {
  const found = []
  const walk = (dir, d) => {
    if (d > 3) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) { if (!TSCONFIG_SKIP.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), d + 1) }
      else if (/^tsconfig(?:\.[\w-]+)?\.json$/.test(e.name)) found.push(path.join(dir, e.name))
    }
  }
  walk(root, 0)
  return found
}

function loadTsconfig(file, depth = 0, seen = new Set()) {
  const abs = path.resolve(file)
  if (depth > 5 || seen.has(abs)) return null
  seen.add(abs)
  let raw
  try { raw = parseJsonc(fs.readFileSync(abs, 'utf8')) } catch { return null }
  let options = { ...raw.compilerOptions }
  if (typeof raw.extends === 'string' && raw.extends.startsWith('.')) {
    const target = path.resolve(path.dirname(abs), raw.extends)
    const cands = fs.existsSync(target) && fs.statSync(target).isFile() ? [target] : [`${target}.json`, path.join(target, 'tsconfig.json')]
    const parent = cands.filter((c) => fs.existsSync(c)).map((c) => loadTsconfig(c, depth + 1, seen)).find(Boolean)
    if (parent) options = { ...parent.options, ...options }
  }
  return { file: abs, options, extends: raw.extends ?? null }
}

export function checkTsconfigFalseGreen(pluginDir) {
  const root = path.resolve(pluginDir), tsconfigs = collectTsconfigs(root), findings = [], seen = new Set()
  for (const file of tsconfigs) {
    const loaded = loadTsconfig(file)
    if (!loaded?.options?.paths || typeof loaded.options.paths !== 'object') continue
    const baseDir = loaded.options.baseUrl ? path.resolve(path.dirname(file), loaded.options.baseUrl) : path.dirname(file)
    for (const [alias, values] of Object.entries(loaded.options.paths)) {
      for (const value of Array.isArray(values) ? values : [values]) {
        if (typeof value !== 'string') continue
        const wc = value.indexOf('*'), abs = path.resolve(baseDir, wc >= 0 ? value.slice(0, wc) : value)
        const exists = fs.existsSync(abs) || (wc < 0 && ['.ts', '.tsx', '.d.ts', '.js', '.jsx', '.json'].some((ext) => fs.existsSync(abs + ext)))
        const key = `${alias}\0${abs}`
        if (exists || seen.has(key)) continue
        seen.add(key)
        findings.push({
          kind: 'tsconfig-paths-missing', severity: /deepseek|@deepseek-ai|\bdsh\b/i.test(`${alias} ${value}`) ? 'high' : 'medium',
          file: path.relative(root, file), alias, target: value, resolved: abs,
          message: 'paths 目标不存在：TypeScript 会静默回落到 node_modules 里的已发布类型，本地 typecheck 可能全绿而实际类型是旧的',
          hint: '把指向的 checkout 拉回来，或删掉这条 alias 改用目标版本的 node_modules 类型',
        })
      }
    }
  }
  return { checked: true, tsconfigs: tsconfigs.map((f) => path.relative(root, f)), findings, count: findings.length }
}

export function checkPrefixSplit(globalDsh, cliVersion) {
  if (!globalDsh?.version || !cliVersion || globalDsh.version === cliVersion) return null
  return { mismatch: true, nodeModulesVersion: globalDsh.version, nodeModulesLocation: globalDsh.location || null, cliVersion, message: `全局 node_modules 宿主 (${globalDsh.version}) 与 PATH 中的 dsh CLI (${cliVersion}) 版本分裂，存在多前缀安装冲突` }
}

export function checkNodeRuntime(globalDsh, currentVersion = process.version, capabilities = null) {
  const current = String(currentVersion || '').replace(/^v/, '')
  const required = capabilities?.nodeRange ?? probeHostCapabilities(globalDsh).nodeRange
  if (!required || !current) return { current: current || null, required, verdict: CHECK_VERDICT.UNKNOWN, reason: '未检测到宿主 engines.node 声明' }
  const ok = satisfiesRange(current, required)
  return { current, required, verdict: ok ? CHECK_VERDICT.PASS : CHECK_VERDICT.FAIL, reason: ok ? `Node.js ${current} 满足宿主 engines.node (${required})` : `Node.js ${current} 不满足宿主 ${globalDsh?.version || ''} 的 engines.node (${required})，请升级至 Node.js 24.22.3+ 或 26.13.1+` }
}

let psCache = { at: 0, list: null }
function parsePsLines(text, skipRe) {
  const running = []
  for (const line of String(text || '').split('\n')) {
    if (/\bdsh\b/.test(line) && /web|desktop|serve/.test(line) && !skipRe.test(line)) {
      const [pid, elapsed, ...rest] = line.trim().split(/\s+/)
      running.push({ pid, elapsed, command: rest.join(' ') })
    }
  }
  return running
}
function readRunningDshProcesses() {
  if (psCache.list && Date.now() - psCache.at < 1500) return psCache.list
  let running = []
  try {
    const pids = []
    for (const line of execFileSync('pgrep', ['-fl', 'dsh'], { encoding: 'utf8' }).split('\n')) {
      if (/\bdsh\b/.test(line) && /web|desktop|serve/.test(line) && !/pgrep/.test(line)) {
        const pid = line.trim().split(/\s+/)[0]
        if (/^\d+$/.test(pid)) pids.push(pid)
      }
    }
    if (pids.length) running = parsePsLines(execFileSync('ps', ['-p', pids.join(','), '-o', 'pid=,etime=,command='], { encoding: 'utf8' }), /ps -p/)
  } catch (err) {
    // pgrep 退出码 1 表示无匹配进程；仅当 pgrep 不存在时回退 ps -eo
    if (err?.code === 'ENOENT') {
      try { running = parsePsLines(execFileSync('ps', ['-eo', 'pid,etime,command'], { encoding: 'utf8' }), /ps -eo/) } catch {}
    }
  }
  psCache = { at: Date.now(), list: running }
  return running
}

// 从各 profile 的 cordis.patch.yml 里读取 ui-cua 条目的显式开关。
// DSH 0.3.0-rc.3 起 @deepseek-ai/dsh-cua 的 Config.enabled 默认值由 false 改为 true，
// 所以既要识别显式开启，也要识别显式关闭；按条目切块，避免跨插件误匹配。
function detectUiCuaSwitch(installedPlugins = []) {
  let enabled = false, disabled = false
  for (const { patchFile } of installedPlugins) {
    let text = ''
    try { text = patchFile && fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '' } catch { continue }
    if (!/ui-cua|@deepseek-ai\/dsh-cua/.test(text)) continue
    for (const block of text.split(/(?=^\s*-\s)/m)) {
      if (!/^\s*-\s/.test(block)) continue
      const live = block.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
      if (!/(?:id:\s*['"]?ui-cua['"]?|name:\s*['"]?@deepseek-ai\/dsh-cua['"]?)/.test(live)) continue
      if (/^\s*(?:enabled:\s*false|disabled:\s*true)\b/m.test(live)) disabled = true
      else if (/^\s*enabled:\s*true\b/m.test(live)) enabled = true
    }
  }
  return { enabled, disabled }
}

export function probeCuaReadiness({ globalDsh = null, desktopApp = null, profiles = [], installedPlugins = [], overlayFindings = [], platform = process.platform, release = os.release() } = {}) {
  const isWsl = platform === 'linux' && /microsoft/i.test(release)
  const macMajor = platform === 'darwin' ? Number(String(release).split('.')[0]) : 0
  const supportedOs = (platform === 'darwin' && macMajor >= 23) || (platform === 'win32' && process.arch === 'x64')
  const effectiveHost = globalDsh?.version || desktopApp?.hostVersion || null
  const hostReady = Boolean(effectiveHost && compareVersions(effectiveHost, '0.3.0-rc.2') >= 0)
  const cuaDefaultEnabled = Boolean(effectiveHost && compareVersions(effectiveHost, '0.3.0-rc.3') >= 0)
  const cuaMcpProfile = profiles.includes('cua-mcp')
  const uiCua = detectUiCuaSwitch(installedPlugins)
  const uiCuaEnabled = uiCua.enabled, uiCuaDisabled = uiCua.disabled
  const retiredBundleResidual = overlayFindings.some((f) => RETIRED_PACKAGES.has(f.package) && f.package.endsWith('-cua-bundle'))
  const cuaActive = cuaMcpProfile || uiCuaEnabled || (cuaDefaultEnabled && !uiCuaDisabled)
  const verdict = !supportedOs ? 'unsupported-os' : !hostReady ? 'needs-upgrade' : cuaActive ? 'ready' : 'needs-enable'
  return {
    supportedOs, isWsl, hostReady, cuaDefaultEnabled, effectiveHost, uiCuaEnabled, uiCuaDisabled, cuaMcpProfile, retiredBundleResidual, verdict,
    mcpCommand: 'dsh --profile cua-mcp',
    consentEnv: 'DSH_CUA_CONSENT=elicit',
  }
}

export function deriveTargetEnvironment(baseEnv, targetDir, { skipTsconfig = false, skipActivation = false } = {}) {
  const hasTarget = typeof targetDir === 'string' && targetDir.trim().length > 0
  const pluginPkg = hasTarget ? readPackageJson(targetDir) : null
  const peerWindows = Object.entries(pluginPkg?.peerDependencies || {}).filter(([n]) => isDshPackage(n)).map(([name, range]) => ({ package: name, range, floor: peerFloor(range) }))
  const activation = (skipActivation || !hasTarget)
    ? { checked: false, verdict: 'N/A', client: { declared: false, findings: [], perProfile: [], verdict: 'OK' }, clientRisks: [] }
    : diagnoseActivation(targetDir, baseEnv.installedPlugins || [])
  if (!skipActivation && hasTarget) {
    const ch = diagnoseClientHalf({ pluginDir: targetDir, hostRoots: candidateGlobalRoots(), profiles: (baseEnv.profiles || []).map((name) => ({ name, dir: path.join(dshDir(), 'profiles', name) })) })
    if (ch.checked && activation.checked) {
      const ord = { OK: 0, WARN: 1, ERROR: 2 }
      if (ord[ch.verdict] > ord[activation.verdict]) activation.verdict = ch.verdict
      activation.client = { declared: ch.declared, platform: ch.platform, bundleReady: ch.bundleReady, findings: ch.findings ?? [], perProfile: ch.perProfile ?? [], verdict: ch.verdict }
      activation.clientRisks = ch.findings?.filter((f) => f.severity !== 'info') ?? []
    }
  }
  return {
    ...baseEnv,
    falseGreen: (skipTsconfig || !hasTarget) ? { checked: false, tsconfigs: [], findings: [], count: 0 } : checkTsconfigFalseGreen(targetDir),
    activation,
    target: hasTarget ? { dir: path.resolve(targetDir), package: pluginPkg?.name || null, version: pluginPkg?.version || null, peerWindows } : null,
  }
}

export function probeEnvironment(targetDir = process.cwd(), { skipTsconfig = false, skipActivation = false, skipProcesses = false } = {}) {
  const globalDsh = findGlobalDsh()
  const cliVersion = globalDsh?.source === 'node_modules' ? resolveDshCliVersion({ timeout: 1500 }) : null
  const prefixSplit = checkPrefixSplit(globalDsh, cliVersion)
  if (prefixSplit && globalDsh) globalDsh.prefixSplit = prefixSplit

  const desktopApp = probeDesktopApp()
  if (desktopApp?.hostVersion && globalDsh?.version && desktopApp.hostVersion !== globalDsh.version) {
    desktopApp.mismatch = `APP 捆绑宿主 ${desktopApp.hostVersion} ≠ npm 全局宿主 ${globalDsh.version}：desktop profile 的结论以 APP 版本为准，web 等其余 profile 以 npm 版本为准`
  }
  const profiles = listProfiles()
  const overlayFindings = profiles.flatMap((p) => {
    const isDesktop = p.includes('desktop')
    const hasDesktopHost = Boolean(isDesktop && desktopApp?.hostVersion)
    const hostVer = hasDesktopHost ? desktopApp.hostVersion : globalDsh?.version
    const skipGlobalSibling = Boolean(hasDesktopHost && globalDsh?.version && desktopApp.hostVersion !== globalDsh.version)
    return scanOverlay(p, hostVer, { isDesktop: hasDesktopHost, skipGlobalSibling })
  })
  const installedPlugins = listInstalledPlugins()
  const sharedFarmFindings = scanSharedFarm({})
  const runningProcesses = skipProcesses ? [] : readRunningDshProcesses()

  const hasTarget = typeof targetDir === 'string' && targetDir.trim().length > 0
  const pluginPkg = hasTarget ? readPackageJson(targetDir) : null
  const peerWindows = Object.entries(pluginPkg?.peerDependencies || {}).filter(([n]) => isDshPackage(n)).map(([name, range]) => ({ package: name, range, floor: peerFloor(range) }))
  const activation = (skipActivation || !hasTarget)
    ? { checked: false, verdict: 'N/A', client: { declared: false, findings: [], perProfile: [], verdict: 'OK' }, clientRisks: [] }
    : diagnoseActivation(targetDir, installedPlugins)

  if (!skipActivation && hasTarget) {
    const ch = diagnoseClientHalf({ pluginDir: targetDir, hostRoots: candidateGlobalRoots(), profiles: profiles.map((name) => ({ name, dir: path.join(dshDir(), 'profiles', name) })) })
    if (ch.checked && activation.checked) {
      const ord = { OK: 0, WARN: 1, ERROR: 2 }
      if (ord[ch.verdict] > ord[activation.verdict]) activation.verdict = ch.verdict
      activation.client = { declared: ch.declared, platform: ch.platform, bundleReady: ch.bundleReady, findings: ch.findings ?? [], perProfile: ch.perProfile ?? [], verdict: ch.verdict }
      activation.clientRisks = ch.findings?.filter((f) => f.severity !== 'info') ?? []
    }
  }

  const hostCaps = probeHostCapabilities(globalDsh)
  const deskCaps = desktopApp?.appPath ? probeHostCapabilities(globalDsh, { appPath: desktopApp.appPath }) : null
  const serCaps = (c) => (c ? { ...c, clientStaticModules: [...c.clientStaticModules] } : null)
  const cua = probeCuaReadiness({ globalDsh, desktopApp, profiles, installedPlugins, overlayFindings })
  return {
    timestamp: new Date().toISOString(), globalDsh, hostCapabilities: serCaps(hostCaps), nodeRuntime: checkNodeRuntime(globalDsh, process.version, hostCaps),
    desktopApp, desktopCapabilities: serCaps(deskCaps), cua, ghostHost: checkGhostHost(globalDsh, runningProcesses),
    falseGreen: (skipTsconfig || !hasTarget) ? { checked: false, tsconfigs: [], findings: [], count: 0 } : checkTsconfigFalseGreen(targetDir),
    profiles, overlayFindings, sharedFarmFindings, runningProcesses, installedPlugins, activation,
    target: hasTarget ? { dir: path.resolve(targetDir), package: pluginPkg?.name || null, version: pluginPkg?.version || null, peerWindows } : null,
    home: HOME, dshDir: dshDir(),
  }
}

export function summarizeEnvironment(report) {
  return {
    ...report,
    installedPlugins: (report.installedPlugins ?? []).map(({ patchEntries, globalPatchEntries, ...rest }) => ({ ...rest, patchEntryCount: patchEntries?.length ?? 0, globalPatchEntryCount: globalPatchEntries?.length ?? 0 })),
    runningProcesses: (report.runningProcesses ?? []).map((p) => ({ ...p, command: p.command.length > 120 ? `${p.command.slice(0, 120)}…` : p.command })),
  }
}

if (isMainEntry(import.meta.url)) {
  const started = Date.now()
  const USAGE = '用法: node scripts/env-doctor.mjs [<插件目录>] [--brief]'
  const { flags, positional, help } = parseCliFlags(process.argv.slice(2), { booleans: ['brief'], usage: USAGE, exitCode: 2 })
  if (help) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const report = probeEnvironment(positional[0] || process.cwd())
  writeRunLog({
    kind: RUN_KIND.DOCTOR, time: new Date().toISOString(), durationMs: Date.now() - started,
    plugin: report.target?.package ? { name: report.target.package, version: report.target.version, dir: report.target.dir } : null,
    subject: report.target?.package ? null : 'env', ...toolStamp(),
    host: { version: report.globalDsh?.version ?? report.desktopApp?.hostVersion ?? null },
    doctor: { nodeRuntime: report.nodeRuntime?.verdict ?? null, ghostHost: report.ghostHost?.verdict ?? null, overlayFindings: report.overlayFindings?.length ?? 0, sharedFarmBroken: report.sharedFarmFindings?.brokenCount ?? 0, falseGreen: report.falseGreen?.count ?? 0, activation: report.activation?.verdict ?? null, desktopMismatch: report.desktopApp?.mismatch ?? null },
  })
  const brief = Boolean(flags.brief)
  printJson(brief ? summarizeEnvironment(report) : report)
  if (brief) {
    process.stderr.write(`\n全局 DSH: ${report.globalDsh?.version || '未检测到'} | Node: ${report.nodeRuntime?.verdict || 'unknown'} | CUA: ${report.cua?.verdict || 'unknown'} | 覆盖层: ${report.overlayFindings.length} | 幽灵宿主: ${report.ghostHost.verdict}\n`)
  } else {
    const farm = report.sharedFarmFindings
    const nodeLine = report.nodeRuntime
      ? `Node.js 运行时: ${report.nodeRuntime.current || '未知'} (${report.nodeRuntime.verdict}` +
        (report.nodeRuntime.verdict === CHECK_VERDICT.FAIL ? ` — ⚠ ${report.nodeRuntime.reason}` : report.nodeRuntime.required ? `，要求 ${report.nodeRuntime.required}` : '') +
        ')\n'
      : ''
    process.stderr.write(
      `\n全局 DSH: ${report.globalDsh?.version || '未检测到'} (${report.globalDsh?.source || 'n/a'})\n` +
      nodeLine +
      (report.desktopApp
        ? `桌面 APP 捆绑宿主: ${report.desktopApp.hostVersion || '读取失败'}${report.desktopApp.mismatch ? `（⚠ ${report.desktopApp.mismatch}）` : ''}\n`
        : '') +
      `CUA 就绪度: ${report.cua?.verdict || 'unknown'}\n` +
      `profiles: ${report.profiles.join(', ') || '无'}\n` +
      `覆盖层问题: ${report.overlayFindings.length} 处` +
      (farm && farm.brokenCount ? `｜共享农场悬空软链: ${farm.brokenCount} 处（指向宿主 ${farm.hostBackedBroken}）` : '') + '\n' +
      `运行中宿主进程: ${report.runningProcesses.length} 个\n` +
      `幽灵宿主判定: ${report.ghostHost.verdict}（${report.ghostHost.reason}）\n` +
      `tsconfig 假绿: ${report.falseGreen.count} 处` +
      (report.falseGreen.count ? `（${report.falseGreen.findings.map((f) => f.alias).join('、')}）` : '') + '\n' +
      (report.activation?.checked
        ? `目标插件启用就绪: ${report.activation.verdict}${report.activation.pendingRisks?.length ? `（Silent Pending 风险 ${report.activation.pendingRisks.length} 处）` : ''}${report.activation.client ? `｜客户端半: ${report.activation.client.verdict}${report.activation.clientRisks?.length ? `（死链 ${report.activation.clientRisks.length} 处）` : ''}` : ''}\n`
        : report.activation?.verdict === 'N/A'
          ? `目标插件启用就绪: N/A（${report.activation.reason}）\n`
          : '')
    )
  }
}
