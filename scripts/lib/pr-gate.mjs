// pr-gate.mjs —— 向其他插件提 PR 前的基线守卫（Git origin/HEAD + npm 最新版 + 工作区干净度）。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { gitChildEnv } from './proc-env.mjs'
import { readPackageJson } from './package-json.mjs'
import { compareVersions } from './scanner.mjs'
import { cacheRoot } from './cache-root.mjs'

export const PR_BASELINE_STATES = Object.freeze({
  READY: 'ready',
  READY_WITH_LOCAL_CHANGES: 'ready-with-local-changes',
  OFFLINE_CLEAN: 'offline-clean',
  BEHIND_UPSTREAM: 'behind-upstream',
  DIRTY: 'dirty',
  NPM_AHEAD: 'npm-ahead',
  NO_REMOTE: 'no-remote',
  REMOTE_UNREACHABLE: 'remote-unreachable',
  WORKTREE_UNKNOWN: 'worktree-unknown',
})

const SPAWN_SHELL = process.platform === 'win32'
const NPM_PKG_TTL_MS = 60 * 60 * 1000
const npmPkgCachePath = () => path.join(cacheRoot(), 'npm-pkg-versions.json')

function readCachedPkgVersion(pkgName, maxAgeMs = NPM_PKG_TTL_MS) {
  try {
    const e = JSON.parse(fs.readFileSync(npmPkgCachePath(), 'utf8'))?.[pkgName]
    if (e && typeof e.at === 'number' && Date.now() - e.at < maxAgeMs) return { hit: true, version: e.version ?? null }
  } catch {}
  return { hit: false, version: null }
}

function writeCachedPkgVersion(pkgName, version) {
  try {
    const file = npmPkgCachePath()
    let all = {}
    try { all = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch {}
    all[pkgName] = { version: version ?? null, at: Date.now() }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(all))
  } catch {}
}

const runGit = (dir, args, timeout = 5000) => execFileSync('git', ['-C', dir, ...args], {
  encoding: 'utf8', env: gitChildEnv().env, timeout, stdio: ['ignore', 'pipe', 'ignore'],
}).trim()

function isInsideGitWorkTree(dir) {
  if (!dir || !fs.existsSync(dir)) return false
  if (fs.existsSync(path.join(dir, '.git'))) return true
  try { return runGit(dir, ['rev-parse', '--is-inside-work-tree'], 2000) === 'true' } catch { return false }
}

function fetchNpmLatestVersion(pkgName) {
  const c = readCachedPkgVersion(pkgName)
  if (c.hit) return c.version
  try {
    const v = execFileSync('npm', ['view', pkgName, 'version'], { encoding: 'utf8', shell: SPAWN_SHELL, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
    writeCachedPkgVersion(pkgName, v)
    return v
  } catch { return null }
}

export async function fetchNpmLatestVersionAsync(pkgName, { fetcher = null } = {}) {
  const c = readCachedPkgVersion(pkgName)
  if (c.hit) return c.version
  try {
    const res = await (fetcher || fetch)(`https://registry.npmjs.org/${encodeURIComponent(pkgName).replace('%40', '@')}/latest`, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) { if (res.status === 404) writeCachedPkgVersion(pkgName, null); return null }
    const data = await res.json()
    const v = typeof data?.version === 'string' ? data.version : null
    writeCachedPkgVersion(pkgName, v)
    return v
  } catch { return null }
}

function finalizeBaseline({ pluginDir, offline, dirty, remote, localHead, remoteHead, pkg, npmVersion, allowDirtyOnHead }) {
  const base = { remote, localHead, remoteHead, localVersion: pkg?.version ?? null, npmVersion }
  if (!offline && npmVersion && pkg?.version && compareVersions(npmVersion, pkg.version) > 0) {
    return { ...base, status: PR_BASELINE_STATES.NPM_AHEAD, ready: false, upstreamUpdated: true, reason: `npm 最新版 (${npmVersion}) 高于本地 (${pkg.version})，上游可能已发新版修复`, action: 'git pull --ff-only' }
  }
  if (dirty) {
    if (allowDirtyOnHead) {
      let diffStat = null
      try { diffStat = runGit(pluginDir, ['diff', '--stat'], 3000) || null } catch {}
      return { ...base, status: PR_BASELINE_STATES.READY_WITH_LOCAL_CHANGES, ready: true, dirty: true, verifiedRemote: !offline, diffStat, reason: offline ? '本地存在未提交适配改动（离线模式，未核对远端）' : '本地基线与上游 origin/HEAD 一致，当前工作区含待提交的本地适配改动', action: null }
    }
    return { ...base, status: PR_BASELINE_STATES.DIRTY, ready: false, reason: '工作区存在未提交改动，请先清理或暂存后再基于干净基线建 PR 分支', action: 'git status' }
  }
  if (offline) return { ...base, status: PR_BASELINE_STATES.OFFLINE_CLEAN, ready: true, verifiedRemote: false, reason: '工作区干净（离线模式，未核对远端）', action: null }
  return { ...base, status: PR_BASELINE_STATES.READY, ready: true, verifiedRemote: true, reason: '本地与上游 origin/HEAD 一致且工作区干净', action: null }
}

function inspectGitState(pluginDir, { offline = false } = {}) {
  if (!isInsideGitWorkTree(pluginDir)) return { earlyReturn: { status: PR_BASELINE_STATES.NO_REMOTE, ready: false, reason: '目标目录不是 Git 仓库', action: null } }
  let remote = null, localHead = null
  try {
    remote = runGit(pluginDir, ['remote', 'get-url', 'origin'], 3000)
    localHead = runGit(pluginDir, ['rev-parse', 'HEAD'], 3000)
  } catch { return { earlyReturn: { status: PR_BASELINE_STATES.NO_REMOTE, ready: false, reason: '缺少 origin 远端或无法解析 HEAD', action: null } } }
  let dirty = false
  try { dirty = runGit(pluginDir, ['status', '--porcelain'], 3000).length > 0 }
  catch (err) {
    // 读不到工作区状态不能当干净：git status 超时或被残缺 git 配置组打断时，
    // 旧实现让 dirty 留 false，结论直接给 ready「工作区干净」，PR 基线守卫等于虚设。
    return { earlyReturn: { status: PR_BASELINE_STATES.WORKTREE_UNKNOWN, ready: false, remote, localHead, reason: `无法读取工作区状态（git status 失败：${err?.message || err}），不能确认是否干净`, action: 'git status' } }
  }
  let remoteHead = null
  if (!offline) {
    try { remoteHead = runGit(pluginDir, ['ls-remote', 'origin', 'HEAD'], 6000).split(/\s+/)[0] || null }
    catch { return { earlyReturn: { status: PR_BASELINE_STATES.REMOTE_UNREACHABLE, ready: false, remote, localHead, reason: '无法访问 origin 远端（网络不可达或无权限），无法确认是否最新', action: null } } }
    if (remoteHead && localHead !== remoteHead) {
      let aheadOnly = false
      try { runGit(pluginDir, ['merge-base', '--is-ancestor', remoteHead, 'HEAD'], 3000); aheadOnly = true } catch {}
      if (!aheadOnly) {
        return { earlyReturn: { status: PR_BASELINE_STATES.BEHIND_UPSTREAM, ready: false, upstreamUpdated: true, remote, localHead, remoteHead, reason: `本地 HEAD (${localHead.slice(0, 7)}) 落后于上游 origin/HEAD (${remoteHead.slice(0, 7)})`, action: 'git pull --ff-only' } }
      }
    }
  }
  return { earlyReturn: null, remote, localHead, remoteHead, dirty }
}

export function checkPrBaseline(pluginDir, { offline = false, checkNpm = true, allowDirtyOnHead = false, npmVersionFetcher = null } = {}) {
  const gs = inspectGitState(pluginDir, { offline })
  if (gs.earlyReturn) return gs.earlyReturn
  const pkg = readPackageJson(pluginDir)
  const npmVersion = !offline && checkNpm && pkg?.name && pkg?.version ? (npmVersionFetcher ? npmVersionFetcher(pkg.name) : fetchNpmLatestVersion(pkg.name)) : null
  return finalizeBaseline({ pluginDir, offline, ...gs, pkg, npmVersion, allowDirtyOnHead })
}

export async function checkPrBaselineAsync(pluginDir, { offline = false, checkNpm = true, allowDirtyOnHead = false, fetcher = null } = {}) {
  const gs = inspectGitState(pluginDir, { offline })
  if (gs.earlyReturn) return gs.earlyReturn
  const pkg = readPackageJson(pluginDir)
  const npmVersion = !offline && checkNpm && pkg?.name && pkg?.version ? await fetchNpmLatestVersionAsync(pkg.name, { fetcher }) : null
  return finalizeBaseline({ pluginDir, offline, ...gs, pkg, npmVersion, allowDirtyOnHead })
}
