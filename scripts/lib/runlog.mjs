// lib/runlog.mjs —— 本地运行日志、索引、mtime 变更探测与脱敏。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitChildEnv } from './proc-env.mjs'
import { readPackageJson } from './package-json.mjs'
import { phasesOf, summaryOf, STAGE_STATUS, SMOKE_STATUS, TYPECHECK_STATUS } from './run-states.mjs'

const DEFAULT_LOG_ROOT = path.join(os.homedir(), '.local', 'state', 'dsh-plugin-fast-adapt', 'runs')
const LEGACY_LOG_ROOT = path.join(os.homedir(), '.cache', 'dsh-plugin-fast-adapt', 'runs')
const TOOL_ROOT = path.resolve(import.meta.dirname, '..', '..')
const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', '.trash', 'coverage', 'tmp'])

export const RUN_KIND = Object.freeze({ RUN: 'run', AUDIT: 'audit', SMOKE: 'smoke', DOCTOR: 'doctor', FLEET: 'fleet' })
export const runKindOf = (rec) => rec?.kind || (rec?.source ? RUN_KIND.AUDIT : RUN_KIND.RUN)
export const isFullRun = (rec) => runKindOf(rec) === RUN_KIND.RUN
export const realLogRoots = () => [DEFAULT_LOG_ROOT, LEGACY_LOG_ROOT]
export const toolStamp = () => ({ tool: { version: readPackageJson(TOOL_ROOT)?.version ?? null }, toolDir: TOOL_ROOT })

export function migrateLogRoot(root, legacyRoot = LEGACY_LOG_ROOT) {
  try {
    if (legacyRoot === root || !fs.existsSync(legacyRoot) || fs.readdirSync(legacyRoot).length === 0) return false
    if (fs.existsSync(root)) {
      if (fs.readdirSync(root).length > 0) return false
      fs.rmdirSync(root)
    }
    fs.mkdirSync(path.dirname(root), { recursive: true })
    fs.renameSync(legacyRoot, root)
    return true
  } catch { return false }
}

export function getLogRoot() {
  if (process.env.DSH_PFA_RUNS_DIR) return process.env.DSH_PFA_RUNS_DIR
  migrateLogRoot(DEFAULT_LOG_ROOT)
  return DEFAULT_LOG_ROOT
}

const indexFile = () => path.join(getLogRoot(), 'index.jsonl')

// 工具 git 信息：commit 按 toolDir 进程内缓存（HEAD 不变则复用）；dirty 每次现问——
// dirty 是工作树瞬时态，缓存它会让同一进程内「提交后未改/改后未提交」都报旧值
// （自检用例在同一进程内先 clean 后 dirty，已抓到此回归）。写日志收尾的成本只剩 1 次 git status。
const toolCommitCache = new Map()
function toolGitInfo(toolDir) {
  if (!toolDir) return { commit: null, dirty: null }
  const env = gitChildEnv().env
  let commit = null
  if (toolCommitCache.has(toolDir)) commit = toolCommitCache.get(toolDir)
  else {
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { env, cwd: toolDir, encoding: 'utf8' }).trim() } catch {}
    toolCommitCache.set(toolDir, commit)
  }
  let dirty = null
  try { dirty = execFileSync('git', ['status', '--porcelain'], { env, cwd: toolDir, encoding: 'utf8' }).trim().length > 0 } catch {}
  return { commit, dirty }
}

const pruneState = new Map()
export function pruneRuns(root = getLogRoot(), { retentionDays = 90, now = Date.now() } = {}) {
  const cutoff = now - retentionDays * 86400_000
  let names = []
  try { names = fs.readdirSync(root) } catch { return { pruned: [] } }
  const pruned = []
  for (const name of names) {
    if (name === 'index.jsonl') continue
    const file = path.join(root, name)
    try { if (fs.statSync(file).mtimeMs < cutoff) { fs.rmSync(file); pruned.push(name) } } catch {}
  }
  if (pruned.length) {
    try {
      const idx = path.join(root, 'index.jsonl')
      const set = new Set(pruned)
      const kept = fs.readFileSync(idx, 'utf8').split('\n').filter(Boolean).filter((l) => { try { return !set.has(JSON.parse(l).file) } catch { return true } })
      fs.writeFileSync(idx, kept.length ? `${kept.join('\n')}\n` : '')
    } catch {}
  }
  return { pruned }
}

export function writeRunLog(payload, opts = {}) {
  const { now = new Date() } = opts || {}
  if (process.env.DSH_PFA_NO_LOG === '1') return null
  try {
    const root = getLogRoot()
    fs.mkdirSync(root, { recursive: true })
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    const kind = runKindOf(payload)
    const plugin = payload.plugin?.name || payload.subject || 'unknown'
    const base = `${stamp}-${String(plugin).replace(/[^\w.-]/g, '_')}`
    let file = path.join(root, `${base}.json`)
    for (let n = 2; fs.existsSync(file); n++) file = path.join(root, `${base}-${n}.json`)
    // toolStamp() 把 toolDir 放在 payload 里，run.mjs 放在第二参 opts.toolDir；
    // 显式传 { toolDir: null }（如自检跳过 git）优先，否则回退 payload.toolDir，并从落盘顶层剥离冗余 toolDir。
    const explicitToolDir = opts && Object.hasOwn(opts, 'toolDir') ? opts.toolDir : undefined
    const { toolDir: payloadToolDir, ...cleanPayload } = payload || {}
    const resolvedToolDir = explicitToolDir !== undefined ? explicitToolDir : (payloadToolDir ?? null)
    const { commit, dirty } = toolGitInfo(resolvedToolDir)
    const record = {
      ...cleanPayload, kind,
      tool: { name: 'plugin-fast-adapt', version: cleanPayload.tool?.version ?? null, dir: resolvedToolDir, commit, dirty },
      machine: { platform: process.platform, node: process.version },
    }
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
    const summary = {
      file: path.basename(file), time: record.time, kind,
      toolVersion: record.tool.version, toolCommit: record.tool.commit, toolDirty: record.tool.dirty,
      plugin: record.plugin?.name ?? null, pluginVersion: record.plugin?.version ?? null,
      hostVersion: record.host?.version ?? null, window: record.window ?? null, verdict: record.version?.verdict ?? null,
      phases: phasesOf(record), ...summaryOf(record),
      priorityCounts: record.audit?.priorityCounts ?? null,
      doctor: record.doctor ? { ghostHost: record.doctor.ghostHost ?? null, overlayFindings: record.doctor.overlayFindings ?? null, falseGreen: record.doctor.falseGreen ?? null, activation: record.doctor.activation ?? null } : null,
      fleet: record.fleet?.counts ?? null,
      durationMs: record.durationMs ?? null,
    }
    fs.appendFileSync(indexFile(), `${JSON.stringify(summary)}\n`)
    // 淘汰检查按日节流：每次写日志都全目录 stat + 可能重写整个索引，在收尾关键路径上纯浪费（209 条后明显）。
    // 当日首写才全扫一次；跨日或长命进程次日首写自动再扫，保留期语义不变（90 天）。
    try {
      const dayKey = now.toISOString().slice(0, 10)
      if (pruneState.get(root) !== dayKey) {
        pruneRuns(root, { now: now.getTime() })
        pruneState.set(root, dayKey)
      }
    } catch {}
    return { file, index: indexFile() }
  } catch { return null }
}

export function listRuns(limit = 20, { kinds } = {}) {
  const idx = indexFile()
  if (!fs.existsSync(idx)) return []
  const wanted = kinds ? new Set(kinds) : null
  const out = []
  for (const line of fs.readFileSync(idx, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const rec = JSON.parse(line)
      if (!wanted || wanted.has(runKindOf(rec))) out.push(rec)
    } catch { if (!wanted) out.push({ file: line, parseError: true }) }
  }
  return out.slice(-limit).reverse()
}

export function getLatestSuccessfulRun(pluginName, { root } = {}) {
  const idx = root ? path.join(root, 'index.jsonl') : indexFile()
  if (!fs.existsSync(idx)) return null
  const lines = fs.readFileSync(idx, 'utf8').split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const rec = JSON.parse(lines[i])
      if (isFullRun(rec) && rec.plugin === pluginName && rec.phases?.scan !== STAGE_STATUS.ERROR
        && rec.phases?.smoke !== SMOKE_STATUS.FAIL && rec.smoke !== false
        && rec.typecheck !== TYPECHECK_STATUS.FAIL && (rec.criticalOrHigh ?? 0) === 0) return rec
    } catch {}
  }
  return null
}

export function isPluginUnmodifiedSince(pluginDir, sinceIsoTime) {
  const sinceMs = typeof sinceIsoTime === 'number' ? sinceIsoTime : new Date(sinceIsoTime).getTime()
  if (Number.isNaN(sinceMs)) return false
  try { if (fs.statSync(path.join(pluginDir, 'package.json')).mtimeMs > sinceMs) return false } catch { return false }
  const check = (dir, depth = 0) => {
    if (depth > 5) return true
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return false }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_SCAN_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      try {
        if (fs.statSync(full).mtimeMs > sinceMs) return false
        if (ent.isDirectory() && !check(full, depth + 1)) return false
      } catch { return false }
    }
    return true
  }
  return check(pluginDir)
}

export function resolveRunFile(id) {
  if (path.isAbsolute(id) && fs.existsSync(id)) return id
  const direct = path.join(getLogRoot(), id)
  if (fs.existsSync(direct)) return direct
  const idx = indexFile()
  if (fs.existsSync(idx)) {
    const hit = fs.readFileSync(idx, 'utf8').split('\n').filter(Boolean).find((l) => l.includes(id))
    if (hit) {
      try {
        const cand = path.join(getLogRoot(), JSON.parse(hit).file)
        if (fs.existsSync(cand)) return cand
      } catch {}
    }
  }
  return null
}

function homeShortForm(home) {
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync(`for %I in ("${home}") do @echo %~sI`, { encoding: 'utf8', shell: true }).trim()
    return out && out !== home ? out : null
  } catch { return null }
}

export function homePathForms() {
  const home = os.homedir(), forms = new Set([home])
  try { forms.add(fs.realpathSync(home)) } catch {}
  const short = homeShortForm(home)
  if (short) forms.add(short)
  return [...forms].filter((f) => f && f !== '/')
}

export function sanitizeText(text) {
  const user = path.basename(os.homedir())
  let out = String(text)
  for (const form of homePathForms().sort((a, b) => b.length - a.length)) out = out.split(form).join('~')
  if (user && user.length > 2) out = out.split(user).join('<user>')
  try { const host = os.hostname(); if (host) out = out.split(host).join('<host>') } catch {}
  return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
}

export const sanitizeRun = (runFile) => sanitizeText(fs.readFileSync(runFile, 'utf8'))
