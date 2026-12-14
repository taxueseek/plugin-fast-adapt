#!/usr/bin/env node
// guide-sync.mjs —— 定目标版本 + 获取官方升级指南（分支快照优先，tag 离线兜底）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitChildEnv, removeDirSafely } from './lib/proc-env.mjs'
import { printJson, compareVersions } from './lib/scanner.mjs'
import { listGuideVersions } from './lib/guide-parser.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { cacheRoot as resolveCacheRoot } from './lib/cache-root.mjs'
import { VERSION_VERDICT } from './lib/run-states.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { parseCliFlags } from './lib/usage.mjs'

const DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/@deepseek-ai/dsh/dist-tags'
const HARNESS_REPO = 'https://github.com/deepseek-ai/deepseek-harness.git'
const GUIDES_BRANCH = process.env.DSH_HARNESS_BRANCH || null
const METADATA_TTL_MS = 60 * 60 * 1000
const SNAPSHOT_DIR = 'harness-guides-branch'
const SNAPSHOT_META = '.pfa-snapshot.json'
const MISSING_TAG_RE = /Remote branch \S+ not found/

export const SPARSE_DOC_PATHS = [
  'docs/upgrade-guide', 'docs/defensive-patterns', 'docs/persistence-changes',
  'docs/capability-seams.md', 'docs/capability-seams.zh.md',
  'docs/event-producer-consumer.md', 'docs/event-producer-consumer.zh.md',
  'docs/rescope.md', 'docs/rescope.zh.md',
  'docs/session-format-status.md', 'docs/session-format-status.zh.md',
  'docs/dependency-catalog.json', 'docs/persistence-catalog.md', 'docs/persistence-catalog.zh.md', 'docs/persistence-schema.json',
]

const defaultCacheRoot = () => resolveCacheRoot()
const metadataCachePath = () => path.join(defaultCacheRoot(), 'npm-metadata.json')
const cacheDirFor = (v, cr = null) => path.join(cr || defaultCacheRoot(), `harness-dsh-v${v}`)

function readCachedMetadata(p = metadataCachePath()) {
  try { const r = JSON.parse(fs.readFileSync(p, 'utf8')); return typeof r.fetchedAt === 'number' && r.data?.['dist-tags'] ? r : null } catch { return null }
}

export async function fetchNpmMetadata({ fetcher = null, maxAgeMs = METADATA_TTL_MS, cachePath = null } = {}) {
  const p = cachePath || metadataCachePath(), cached = readCachedMetadata(p)
  if (cached && Date.now() - cached.fetchedAt < maxAgeMs) return { ...cached.data, _metadataSource: 'cache' }
  try {
    const res = await (fetcher || fetch)(DIST_TAGS_URL, { signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`npm registry 返回 ${res.status}`)
    const tags = await res.json()
    if (!tags || typeof tags !== 'object' || !Object.keys(tags).length) throw new Error('dist-tags 响应为空')
    const data = { 'dist-tags': tags }
    try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify({ fetchedAt: Date.now(), data })) } catch {}
    return { ...data, _metadataSource: 'network' }
  } catch (err) {
    if (cached) return { ...cached.data, _metadataSource: 'stale-cache' }
    throw err
  }
}

export function resolveTargetVersion(localVersion, distTags) {
  const channels = ['latest', 'next', 'alpha'].filter((c) => distTags?.[c]).map((c) => ({ channel: c, version: distTags[c] }))
  if (!localVersion) return { verdict: VERSION_VERDICT.UNKNOWN_LOCAL, localVersion: null, channels, target: distTags?.latest || null, reason: '未检测到本机 DSH 版本，默认跟随 latest。' }
  const onChannel = channels.find((c) => compareVersions(c.version, localVersion) === 0)
  if (onChannel) return { verdict: VERSION_VERDICT.UP_TO_DATE_ON_CHANNEL, localVersion, channels, currentChannel: onChannel.channel, target: null, reason: `本机 ${localVersion} 已是官方 ${onChannel.channel} 通道的最新版，官方无更高版本可跟。` }
  const newer = channels.filter((c) => compareVersions(c.version, localVersion) > 0)
  const highest = [...channels].sort((a, b) => compareVersions(b.version, a.version))[0]
  if (!newer.length) return { verdict: VERSION_VERDICT.AHEAD_OF_UPSTREAM, localVersion, channels, target: null, reason: `本机 ${localVersion} 高于官方所有通道（最高 ${highest?.version}），无需升级。` }
  return { verdict: VERSION_VERDICT.UPGRADE_AVAILABLE, localVersion, channels, target: highest.version, targetChannel: highest.channel, reason: `本机 ${localVersion} → 官方最高 ${highest.channel} 通道的 ${highest.version}。` }
}

function findLocalClone(startDir = process.cwd()) {
  const home = os.homedir(), cands = [process.env.DSH_HARNESS_CLONE, path.resolve(startDir, 'deepseek-harness'), path.resolve(startDir, '..', 'deepseek-harness'), path.resolve(startDir, '..', '..', 'deepseek-harness'), path.join(home, 'deepseek-harness'), path.join(home, 'workspace', 'deepseek-harness'), path.join(home, 'projects', 'deepseek-harness')].filter(Boolean)
  try {
    const docs = path.join(home, 'Documents')
    if (fs.existsSync(docs)) for (const e of fs.readdirSync(docs, { withFileTypes: true })) if (e.isDirectory()) cands.push(path.join(docs, e.name, 'deepseek-harness'))
  } catch {}
  return cands.find((d) => fs.existsSync(path.join(d, 'docs', 'upgrade-guide'))) || null
}

export function syncGuides(targetVersion, { localClone = null, cacheRoot = null } = {}) {
  const cr = cacheRoot || defaultCacheRoot()
  const cachedRoot = path.join(cacheDirFor(targetVersion, cr), 'docs', 'upgrade-guide')
  if (fs.existsSync(cachedRoot)) return { source: 'cache', root: cachedRoot, versions: listGuideVersions(cachedRoot) }
  if (localClone) {
    const root = path.join(localClone, 'docs', 'upgrade-guide')
    if (fs.existsSync(root)) return { source: 'local-clone', root, versions: listGuideVersions(root) }
  }
  return { source: 'unavailable', root: null, versions: [] }
}

export function readSnapshotMeta(dir) {
  try { const m = JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_META), 'utf8')); return typeof m?.fetchedAt === 'number' ? m : null } catch { return null }
}
const gitSync = (args, opts = {}) => execFileSync('git', args, { env: gitChildEnv().env, encoding: 'utf8', stdio: 'pipe', timeout: 120000, ...opts })
const snapshotResult = (dir, source, meta = readSnapshotMeta(dir)) => {
  const root = path.join(dir, 'docs', 'upgrade-guide')
  return { source, root, versions: listGuideVersions(root), commit: meta?.commit ?? null, fetchedAt: meta?.fetchedAt ?? null, branch: meta?.branch ?? GUIDES_BRANCH, stale: source === 'branch-snapshot-stale' }
}

export function syncBranchSnapshot({ cacheRoot = null, branch = GUIDES_BRANCH, maxAgeMs = METADATA_TTL_MS, now = Date.now(), allowRefresh = true } = {}) {
  const dir = path.join(cacheRoot || defaultCacheRoot(), SNAPSHOT_DIR), root = path.join(dir, 'docs', 'upgrade-guide'), meta = readSnapshotMeta(dir)
  if (fs.existsSync(root) && meta && (!branch || meta.branch === branch) && now - meta.fetchedAt < maxAgeMs) return snapshotResult(dir, 'branch-snapshot', meta)
  if (fs.existsSync(root)) {
    if (!allowRefresh) return { ...snapshotResult(dir, 'branch-snapshot-stale', meta), error: '快照已过期且本轮不允许刷新' }
    try {
      gitSync(['-C', dir, 'fetch', '--depth', '1', 'origin', ...(branch ? [branch] : [])])
      gitSync(['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], { timeout: 60000 })
      const refreshed = { commit: gitSync(['-C', dir, 'rev-parse', 'HEAD'], { timeout: 20000 }).trim(), fetchedAt: now, branch: (() => { try { return gitSync(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 20000 }).trim() } catch { return null } })() }
      fs.writeFileSync(path.join(dir, SNAPSHOT_META), JSON.stringify(refreshed))
      return snapshotResult(dir, 'branch-snapshot-refresh', refreshed)
    } catch (err) { return { ...snapshotResult(dir, 'branch-snapshot-stale', meta), error: `分支快照刷新失败，继续用 ${meta?.commit ?? '未知提交'}：${err.message}` } }
  }
  if (!allowRefresh) return { source: 'unavailable', root: null, versions: [], error: '无本地分支快照且本轮不允许联网' }
  if (fs.existsSync(dir)) removeDirSafely(dir)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  const tmp = `${dir}.tmp-${process.pid}`
  try {
    removeDirSafely(tmp)
    gitSync(['clone', '--depth', '1', '--filter=blob:none', '--sparse', ...(branch ? ['--branch', branch] : []), HARNESS_REPO, tmp])
    const created = { commit: gitSync(['-C', tmp, 'rev-parse', 'HEAD'], { timeout: 20000 }).trim(), fetchedAt: now, branch: (() => { try { return gitSync(['-C', tmp, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 20000 }).trim() } catch { return null } })() }
    gitSync(['sparse-checkout', 'set', ...SPARSE_DOC_PATHS], { cwd: tmp })
    fs.writeFileSync(path.join(tmp, SNAPSHOT_META), JSON.stringify(created))
    try { fs.renameSync(tmp, dir) } catch (err) { if (!fs.existsSync(root)) throw err; removeDirSafely(tmp); return snapshotResult(dir, 'branch-snapshot') }
    return snapshotResult(dir, 'branch-snapshot', created)
  } catch (err) { removeDirSafely(tmp); return { source: 'unavailable', root: null, versions: [], error: `拉取分支指南失败（${branch || '默认分支'}）：${err.message}` } }
}

export const guideVersionFor = (res, localVer, distTags, targetVer = null) => targetVer || res?.target || localVer || distTags?.latest || null
export const verifyAuthoritySource = (root, relPath) => ({ path: relPath, present: Boolean(root && fs.existsSync(path.join(root, relPath))) })
export const upstreamCheckExit = (res) => (res?.verdict === VERSION_VERDICT.UPGRADE_AVAILABLE ? 1 : 0)

export function cloneGuides(targetVersion, { cacheRoot = null } = {}) {
  const tag = `dsh-v${targetVersion}`, dest = cacheDirFor(targetVersion, cacheRoot || defaultCacheRoot()), tmp = `${dest}.tmp-${process.pid}`
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  try {
    gitSync(['clone', '--depth', '1', '--branch', tag, '--filter=blob:none', '--sparse', HARNESS_REPO, tmp])
    gitSync(['sparse-checkout', 'set', ...SPARSE_DOC_PATHS], { cwd: tmp })
    fs.renameSync(tmp, dest)
  } catch (err) { removeDirSafely(tmp); throw new Error(`拉取官方指南失败（tag ${tag}）：${err.message}`) }
  const root = path.join(dest, 'docs', 'upgrade-guide')
  return { source: 'clone', root, versions: listGuideVersions(root) }
}

export function readMissingTag(tag, distTags, { cacheRoot = null, maxAgeMs = METADATA_TTL_MS } = {}) {
  try {
    const e = JSON.parse(fs.readFileSync(path.join(cacheRoot || defaultCacheRoot(), 'missing-tags.json'), 'utf8'))[tag]
    return e && Date.now() - e.at < maxAgeMs && JSON.stringify(e.distTags) === JSON.stringify(distTags ?? null) ? e : null
  } catch { return null }
}

export function recordMissingTag(tag, distTags, error, { cacheRoot = null } = {}) {
  if (!MISSING_TAG_RE.test(error)) return false
  const cr = cacheRoot || defaultCacheRoot(), file = path.join(cr, 'missing-tags.json')
  let all = {}
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  all[tag] = { at: Date.now(), distTags: distTags ?? null, error }
  try { fs.mkdirSync(cr, { recursive: true }); fs.writeFileSync(file, JSON.stringify(all)); return true } catch { return false }
}

export function fetchReleaseNoteIfMissing(targetVersion, { cacheRoot = null } = {}) {
  if (!targetVersion) return null
  const bare = targetVersion.replace(/^v/, ''), relDir = path.join(cacheRoot || defaultCacheRoot(), 'releases'), relFile = path.join(relDir, `${bare}.json`)
  if (fs.existsSync(relFile)) try { return JSON.parse(fs.readFileSync(relFile, 'utf8')) } catch {}
  try {
    fs.mkdirSync(relDir, { recursive: true })
    const data = JSON.parse(execFileSync('gh', ['release', 'view', `dsh-v${bare}`, '--repo', 'deepseek-ai/deepseek-harness', '--json', 'body,tagName,publishedAt'], { encoding: 'utf8', timeout: 10000 }))
    fs.writeFileSync(relFile, JSON.stringify(data, null, 2))
    return data
  } catch { return null }
}

export async function runGuideSync(localVersion, { clone = false, fetcher = null, localClone = null, cacheRoot = null, targetVersion = null, branchSnapshot = false, offline = false } = {}) {
  const cr = cacheRoot || defaultCacheRoot()
  // 本地优先：调用方给了显式目标版本时，指南获取不依赖 npm dist-tags；
  // 没给目标时也只在本地完全无指南可兜底的情况下才把网络失败当错误抛出。
  let metadata = null, metadataError = null
  const needMetadata = !targetVersion && !offline
  if (needMetadata) {
    try { metadata = await fetchNpmMetadata({ fetcher, cachePath: path.join(cr, 'npm-metadata.json') }) }
    catch (err) { metadataError = err }
  }
  const distTags = metadata?.['dist-tags'] ?? null
  const localCloneFound = localClone ?? findLocalClone()
  const localCloneRoot = localCloneFound ? path.join(localCloneFound, 'docs', 'upgrade-guide') : null
  const localGuideAvailable = Boolean(
    (localCloneRoot && fs.existsSync(localCloneRoot))
    || fs.existsSync(path.join(cr, SNAPSHOT_DIR, 'docs', 'upgrade-guide'))
    || (localVersion ? fs.existsSync(cacheDirFor(localVersion, cr)) : false)
    || (targetVersion ? fs.existsSync(cacheDirFor(targetVersion, cr)) : false),
  )
  if (metadataError && !targetVersion && !localGuideAvailable) throw metadataError
  const resolution = metadata
    ? resolveTargetVersion(localVersion, distTags)
    : {
        verdict: VERSION_VERDICT.UNKNOWN_LOCAL, localVersion: localVersion ?? null, channels: [],
        target: targetVersion || null,
        reason: metadataError ? `npm dist-tags 不可用（${metadataError.message}），以本地版本/显式目标为准`
          : targetVersion ? '未查询 npm dist-tags（显式目标模式，本地优先）' : '未查询 npm dist-tags（离线模式）',
      }
  const guideVersion = guideVersionFor(resolution, localVersion, distTags, targetVersion)
  let guides = { source: 'unavailable', root: null, versions: [] }, snapshotError = null

  if (guideVersion) {
    if (localCloneRoot && fs.existsSync(localCloneRoot)) guides = { source: 'local-clone', root: localCloneRoot, versions: listGuideVersions(localCloneRoot) }
    if (guides.source === 'unavailable' && branchSnapshot) {
      const snap = syncBranchSnapshot({ cacheRoot: cr, allowRefresh: clone })
      if (snap.root) guides = snap; else snapshotError = snap.error
    }
    if (guides.source === 'unavailable') {
      const cached = syncGuides(guideVersion, { cacheRoot: cr })
      if (cached.root) guides = { ...cached, frozen: true, warning: snapshotError }
    }
    if (guides.source === 'unavailable' && clone) {
      const tag = `dsh-v${guideVersion}`, dt = distTags, known = readMissingTag(tag, dt, { cacheRoot: cr })
      if (known) guides = { source: 'error', root: null, versions: [], error: known.error, negativeCache: true }
      else {
        try { guides = { ...cloneGuides(guideVersion, { cacheRoot: cr }), frozen: true } }
        catch (err) { recordMissingTag(tag, dt, err.message, { cacheRoot: cr }); guides = { source: 'error', root: null, versions: [], error: err.message } }
      }
    }
    if (guides.source === 'unavailable') {
      const hostLoc = findGlobalDsh()?.location, hostGuideRoot = hostLoc ? path.join(hostLoc, 'docs', 'upgrade-guide') : null
      if (hostGuideRoot && fs.existsSync(hostGuideRoot)) guides = { source: 'host-bundled', root: hostGuideRoot, versions: listGuideVersions(hostGuideRoot), frozen: true }
    }
    if (guides.root && !guides.versions.some((v) => v.replace(/^v/, '') === guideVersion.replace(/^v/, ''))) {
      fetchReleaseNoteIfMissing(guideVersion, { cacheRoot: cr })
      guides.versions = listGuideVersions(guides.root)
    }
    if (guides.source === 'unavailable' && snapshotError) guides = { source: 'error', root: null, versions: [], error: snapshotError }
  }
  const metadataSource = metadata?._metadataSource
    || (offline ? 'offline' : targetVersion ? 'skipped-explicit-target' : 'unavailable')
  return { resolution, guides, guideVersion, metadataSource, ...(metadataError && !metadata ? { metadataError: String(metadataError.message || metadataError).slice(0, 200) } : {}) }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/guide-sync.mjs [<本机版本>] [--target <扫描目标>] [--clone] [--check]'
  const { flags, positional, help } = parseCliFlags(process.argv.slice(2), { booleans: ['check', 'clone'], values: ['target'], usage: USAGE, exitCode: 2 })
  if (help) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const checkMode = Boolean(flags.check), targetVersion = flags.target ?? null
  const local = positional[0] || (checkMode ? findGlobalDsh()?.version ?? null : null)
  runGuideSync(local, { clone: Boolean(flags.clone) || checkMode, targetVersion, branchSnapshot: true }).then((r) => {
    printJson(r)
    process.stderr.write(`\n本机: ${r.resolution.localVersion || '未检测'} | 判定: ${r.resolution.verdict} | 指南: ${r.guides.source}\n`)
    if (checkMode) process.exit(upstreamCheckExit(r.resolution))
  }).catch((err) => { process.stderr.write(`失败: ${err.message}\n`); process.exit(checkMode ? 2 : 1) })
}
