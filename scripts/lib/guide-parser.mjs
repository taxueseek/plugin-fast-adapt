// lib/guide-parser.mjs —— 解析官方 upgrade-guide 与 Release Note，抽取符号锚点。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { compareVersions } from './scanner.mjs'
import { cacheRoot } from './cache-root.mjs'

export function parseGuideMarkdown(text) {
  const fm = {}
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---/)
  if (fmMatch) {
    for (const line of fmMatch[1].split('\n')) {
      const m = line.match(/^(\w+):\s*(.*)$/)
      if (m) fm[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  const norm = text.replace(/\x1b\]8;[^\x07]*\x07/g, '').replace(/\r/g, '')
  const sec = (name) => norm.match(new RegExp(`##\\s+${name}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|\\n---\\s*$|$)`, 'i'))?.[1]?.trim() || ''
  return { title: norm.match(/^#\s+(.+)$/m)?.[1]?.trim() || '', description: fm.description || '', change: sec('Change'), migration: sec('Migration') }
}

const GENERIC_MEMBERS = new Set([
  'register', 'unregister', 'tools', 'config', 'session', 'options', 'logger', 'apply',
  'exports', 'imports', 'default', 'params', 'result', 'results', 'context', 'service',
  'provider', 'manager', 'handler', 'schema', 'client', 'server', 'plugin', 'plugins',
  'this', 'super', 'value', 'values', 'target', 'source', 'request', 'response',
  'error', 'errors', 'message', 'messages', 'event', 'events', 'state', 'states',
  'resolve', 'reject', 'readFile', 'writeFile', 'existsSync', 'stringify', 'parse',
  'initialize', 'configure', 'validate', 'normalize', 'serialize', 'deserialize',
  'toString', 'valueOf', 'displayName', 'getInstance', 'setTimeout', 'setInterval',
  // Cordis 核心原语不会整体移除；指南提及它们通常只改参数形态（如关联键 . → :）
  'ctx.provide', 'ctx.inject', 'ctx.isolate', 'ctx.intercept',
])
const STRONG_OBJECT_PREFIXES = new Set(['ctx', 'Service', 'Config', 'Context', 'Cordis'])
const PKG_PATH_RE = /@deepseek-ai\/[a-z0-9][\w-]*(?:\/[a-z0-9][\w.-]*)*/g
const REMOVAL_RE = /\b(removed|remove|retired|renamed|deleted|dropped|no longer|replaced by|moved to|exported by|update imports|migrated|migrate|deprecated|discontinue|split into)\b/i
const CONTINUITY_RE = /\b(?:keeps?\s+(?:its|their)\s+(?:form|shape|names?|behavior|semantics|codes?)|unchanged|remains?\s+(?:valid|intact|writable|the\s+same)|(?:is|are)\s+preserved|still\s+(?:works?|functions?|compiles?))\b/i
const BREAK_CLAUSE_SPLIT_RE = /,\s+(?:but|however|though|although|whereas)\b\s*|;\s+/i
const stripTrailingDots = (pkg) => pkg.replace(/\.+$/, '')

function nonContinuityText(text) {
  const keep = []
  for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
    for (const c of s.split(BREAK_CLAUSE_SPLIT_RE)) {
      const t = c.trim()
      if (t && !CONTINUITY_RE.test(t)) keep.push(t)
    }
  }
  return keep.join('\n')
}

function extractTableRemovedPackages(changeText) {
  const removed = []
  let inTable = false, sawSep = false
  for (const raw of changeText.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('|')) { inTable = sawSep = false; continue }
    const cols = line.split('|').slice(1, -1).map((c) => c.trim())
    if (!cols.length) continue
    if (!inTable) { if (/\b(removed|deprecated|retired|old)\b/i.test(cols[0])) { inTable = true; sawSep = false } continue }
    if (!sawSep) { if (/^:?-{3,}:?$/.test(cols[0])) sawSep = true; else inTable = false; continue }
    for (const m of cols[0].matchAll(PKG_PATH_RE)) removed.push(stripTrailingDots(m[0]))
  }
  return removed
}

const SYM_PAT = `\\[?(?:declare\\s+)?(?:[a-zA-Z_][\\w$]*\\.)*[a-zA-Z_][\\w$]*(?:\\[[a-zA-Z_][\\w$.]*\\]|(?:\\.[a-zA-Z_][\\w$]*)*)\\]?(?:\\([^)]*\\))?`
const STRICT_PATTERNS = [
  new RegExp(`\\b(?:[Rr]eplace|[Rr]ename)\\s+(?:every\\s+|the\\s+)?((?:\`?(?:declare\\s+)?${SYM_PAT}\`?\\s+or\\s+){0,3}\`?(?:declare\\s+)?${SYM_PAT}\`?)\\s+(?:with|by|using|to)\\s+\`?(?:declare\\s+)?(\\[?[a-zA-Z_][\\w$]*(?:\\.[a-zA-Z_][\\w$]*)*(?:\\[[a-zA-Z_][\\w$.]*\\])?\\]?(?:\\([^)]*\\))?)\`?`, 'g'),
  /\`?([a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)*(?:\([^)]*\))?)\`?\s*(?:→|->|becomes?|is\s+renamed\s+to|now\s+becomes)\s+\`?([a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)*(?:\([^)]*\))?)/g,
  new RegExp(`\`?(${SYM_PAT})\`?\\s+instead\\s+of\\s+\`?(${SYM_PAT})\`?`, 'g'),
]
const LOOSE_NEW_RE = /\b(?:with|using|by|into)\s+(`?\[?[a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)*(?:\[[a-zA-Z_][\w$.]*\])?\]?(?:\([^)]*\))?`?)(?:\s+and\s+(`?\[?[a-zA-Z_][\w$]*(?:\.[a-zA-Z_][\w$]*)*(?:\[[a-zA-Z_][\w$.]*\])?\]?(?:\([^)]*\))?`?))?/g
const BACKTICK_ITEM_PAT = `\`(\\[?[a-zA-Z_][\\w$]*(?:\\.[a-zA-Z_][\\w$]*)*(?:\\[[a-zA-Z_][\\w$.]*\\])?\\]?(?:\\([^)]*\\))?)\``
const BACKTICK_NEW_LIST_RE = new RegExp(`(?<!\\breferences\\s)\\b(?:to(?:\\s+a|\\s+an)?|uses?)\\s+(${BACKTICK_ITEM_PAT}(?:(?:,\\s*(?:or\\s+|and\\s+)?|\\s+(?:or|and)\\s+)${BACKTICK_ITEM_PAT})*)`, 'g')
const UI_BREADCRUMB_WORD_RE = /^[A-Z][a-z]+$/

function findReplacements(migrationText) {
  const pairs = []
  for (const [idx, re] of STRICT_PATTERNS.entries()) {
    for (const m of migrationText.matchAll(re)) {
      if (!m[1] || !m[2] || m[1] === m[2]) continue
      if (idx === 0) for (const oldRaw of m[1].split(/\s+or\s+/i)) pairs.push([oldRaw, m[2]])
      else if (idx === 2) pairs.push([m[2], m[1]])
      else {
        if (m[0].includes('→') && !m[0].includes('`') && UI_BREADCRUMB_WORD_RE.test(m[1]) && UI_BREADCRUMB_WORD_RE.test(m[2])) continue
        pairs.push([m[1], m[2]])
      }
    }
  }
  const isCode = (raw) => raw.startsWith('`') || /[A-Z_.\[\]]/.test(raw)
  for (const m of migrationText.matchAll(LOOSE_NEW_RE)) {
    if (m[1] && isCode(m[1])) pairs.push([null, m[1]])
    if (m[2] && isCode(m[2])) pairs.push([null, m[2]])
  }
  for (const m of migrationText.matchAll(BACKTICK_NEW_LIST_RE)) {
    const items = [...m[1].matchAll(new RegExp(BACKTICK_ITEM_PAT, 'g'))].map((x) => x[1])
    const firstNorm = normalizeSymbol(items[0])
    const dotPrefix = firstNorm.includes('.') ? firstNorm.slice(0, firstNorm.lastIndexOf('.') + 1) : ''
    for (const item of items) {
      pairs.push([null, item])
      const norm = normalizeSymbol(item)
      if (dotPrefix && norm && !norm.includes('.')) pairs.push([null, `${dotPrefix}${norm}`])
    }
  }
  return pairs
}

const normalizeSymbol = (raw) => raw ? String(raw).replace(/[`'"]/g, '').replace(/^declare\s+/, '').replace(/\s*\(.*$/, '').replace(/^\[|\]$/g, '').trim() : ''
function expandBracketSymbols(raw) {
  if (!raw) return []
  const c = String(raw).replace(/[`'"]/g, '').replace(/^declare\s+/, '').replace(/\s*\(.*$/, '').trim()
  const b = c.match(/^([a-zA-Z_][\w$.]*)\[([a-zA-Z_][\w$.]*)\]$/)
  return b ? [b[1], b[2]] : [c.replace(/^\[|\]$/g, '').trim()]
}

function isIntroducedSymbol(introducedSet, anchor) {
  if (!introducedSet.size) return false
  if (introducedSet.has(anchor)) return true
  const parts = anchor.split('.'), last = parts[parts.length - 1], obj = parts.slice(0, -1).join('.')
  for (const sym of introducedSet) {
    if (!sym.includes('.')) { if (sym === last && !STRONG_OBJECT_PREFIXES.has(parts[0])) return true; continue }
    const sp = sym.split('.')
    if (sp[sp.length - 1] !== last) continue
    const so = sp.slice(0, -1).join('.')
    if (obj === so || obj.endsWith(`.${so}`) || so.endsWith(`.${obj}`)) return true
  }
  return false
}

export function extractAnchors(changeText, migrationText) {
  const blob = `${changeText}\n${migrationText}`
  const anchors = { packages: new Set(), members: new Set(), codes: new Set() }
  const sentences = [...changeText.split(/(?<=[.!?])\s+|\n+/), ...migrationText.split(/(?<=[.!?])\s+|\n+/)]
    .filter((s) => REMOVAL_RE.test(s))
  for (const m of blob.matchAll(PKG_PATH_RE)) {
    const pkg = stripTrailingDots(m[0])
    if (sentences.some((s) => s.includes(pkg))) anchors.packages.add(pkg)
  }
  for (const pkg of extractTableRemovedPackages(changeText)) anchors.packages.add(pkg)

  const memberSource = nonContinuityText(changeText)
  const chains = new Set()
  for (const m of memberSource.matchAll(/\b([A-Za-z][\w$]*(?:\.[A-Za-z_][\w$]*)+)\b/g)) chains.add(m[1])
  for (const m of memberSource.matchAll(/\b([a-z][\w]+)\s*\(/g)) chains.add(m[1])
  // 明确否定导出或移除的裸标识符（如 "no longer exports `parentAgentOptionsForDelegation`"）
  for (const m of memberSource.matchAll(/\b(?:no\s+longer\s+exports|drops?|removes?)\s+`([A-Za-z_$][\w$]{7,})`/g)) {
    if (/[a-z][A-Z]|[A-Z][a-z]/.test(m[1]) || m[1].includes('_')) chains.add(m[1])
  }

  const introduced = new Set()
  for (const [oldRaw, newRaw] of findReplacements(migrationText)) {
    const oldSym = normalizeSymbol(oldRaw)
    for (const s of expandBracketSymbols(newRaw)) if (s) introduced.add(s)
    if (oldSym && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(oldSym)) chains.add(oldSym)
    if (oldSym) introduced.delete(oldSym)
  }

  for (const chain of chains) {
    const parts = chain.split('.'), last = parts[parts.length - 1], isBare = parts.length === 1
    const strong = !isBare && STRONG_OBJECT_PREFIXES.has(parts[0])
    if ((isBare && last.length < 8) || (!isBare && last.length < (strong ? 4 : 6))) continue
    if (GENERIC_MEMBERS.has(chain) || (!strong && GENERIC_MEMBERS.has(last))) continue
    anchors.members.add(chain)
  }

  for (const m of memberSource.matchAll(/['"`]([a-z][a-z0-9]*(?:-[a-z0-9]+)+)['"`]/g)) anchors.codes.add(m[1])
  for (const m of memberSource.matchAll(/['"`]([A-Z][A-Z0-9_]{3,39})['"`]/g)) anchors.codes.add(m[1])
  for (const m of memberSource.matchAll(/\b(?:as|than|code)\s+([A-Z][A-Z0-9_]{3,30})\b/g)) anchors.codes.add(m[1])

  const members = [...anchors.members].sort()
  return {
    packages: [...anchors.packages].sort(),
    members: members.filter((m) => !members.some((o) => o !== m && o.startsWith(`${m}.`))).filter((m) => !isIntroducedSymbol(introduced, m)),
    codes: [...anchors.codes].sort(),
    introduced: [...introduced].sort(),
  }
}

export function parseReleaseNotesToGuides(releaseText, version) {
  if (!releaseText) return []
  const m = releaseText.match(/###\s+(?:Breaking Changes|Other Changes)\s*([\s\S]*?)(?=\n###\s|\n---\s*$|$)/i)
    || releaseText.match(/###\s+(?:破坏性变更|其他变更)\s*([\s\S]*?)(?=\n###\s|\n---\s*$|$)/i)
  const bullets = (m ? m[1] : releaseText).split(/\n(?=[•*-]\s+)/).map((b) => b.replace(/^[•*-]\s+/, '').trim()).filter(Boolean)
  const guides = [], seen = new Set()
  let idx = 1
  for (const item of bullets) {
    const anchors = extractAnchors(item, item)
    if (!anchors.packages.length && !anchors.members.length && !anchors.codes.length) continue
    const key = `${anchors.packages.join(',')}|${anchors.members.join(',')}|${anchors.codes.join(',')}`
    if (seen.has(key)) continue
    seen.add(key)
    guides.push({
      version, topic: `release-${version}-${idx}`, guideFile: `releases/${version}.json#${idx}`,
      titleLine: idx, title: (item.split(/[。\n.!?]/)[0] || `Change ${idx}`).slice(0, 80),
      description: item, change: item, migration: item, anchors, virtual: true,
    })
    idx++
  }
  return guides
}

function resolveReleasesDir(guideRoot, explicitDir = null) {
  if (explicitDir || !guideRoot) return explicitDir
  for (const c of ['releases', '../releases', '../../releases', '../../../releases'].map((r) => path.resolve(guideRoot, r))) {
    if (fs.existsSync(c)) return c
  }
  return null
}

const memGuideIndex = new Map()

// 指南索引指纹：遍历 `<版本>/<主题>/guide.md` 文件清单（rel+mtime+size）后取哈希。
// 只看版本目录 mtime 会漏掉嵌套 guide.md 的修改——版本目录 mtime 不随子文件内容变化，
// 实测修改 topic/guide.md 后预编译索引仍返回旧锚点（2026-12-14）。
function guideRootStamp(guideRoot) {
  let entries
  try { entries = fs.readdirSync(guideRoot, { withFileTypes: true }) } catch { return null }
  const parts = []
  for (const e of entries) {
    if (!e.isDirectory() || !/^v?\d+\.\d+\.\d+/.test(e.name)) continue
    const versionDir = path.join(guideRoot, e.name)
    let topics = []
    try { topics = fs.readdirSync(versionDir, { withFileTypes: true }) } catch { parts.push(`${e.name}:unreadable-dir`); continue }
    for (const t of topics) {
      if (!t.isDirectory()) continue
      const guidePath = path.join(versionDir, t.name, 'guide.md')
      try {
        const st = fs.statSync(guidePath)
        parts.push(`${e.name}/${t.name}:${Math.trunc(st.mtimeMs)}:${st.size}`)
      } catch { parts.push(`${e.name}/${t.name}:unreadable`) }
    }
  }
  if (!parts.length) return null
  parts.sort()
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex')
}

function loadCompiledGuideIndex(guideRoot) {
  if (!guideRoot) return null
  if (!fs.existsSync(guideRoot)) return { stamp: null, versions: [], byVersion: {}, unreadable: [{ file: '.', error: 'ENOENT' }] }
  let stamp
  try { stamp = guideRootStamp(guideRoot) } catch (err) { return { stamp: null, versions: [], byVersion: {}, unreadable: [{ file: '.', error: String(err?.code || err?.message || err) }] } }
  // 根可读但一份指南都没有时 stamp 为 null：与「读不到」分开，索引为空但不算故障。
  if (!stamp) {
    let readable = true
    try { fs.readdirSync(guideRoot, { withFileTypes: true }) } catch { readable = false }
    return readable ? { stamp: null, versions: [], byVersion: {} } : { stamp: null, versions: [], byVersion: {}, unreadable: [{ file: '.', error: 'unreadable' }] }
  }
  const abs = path.resolve(guideRoot)
  const mem = memGuideIndex.get(abs)
  if (mem && mem.stamp === stamp) return mem.data

  // key 带 v3：v2 缓存没有 unreadable 清单，按旧指纹命中会把「没读到」当「无指南」复用；
  // v1 按目录 mtime 生成，可能含过期锚点，同样不复用。
  const key = crypto.createHash('sha1').update(`${abs}\0v3`).digest('hex').slice(0, 16)
  const cacheFile = path.join(cacheRoot(), 'guide-index', `${key}.json`)
  try {
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (cached?.stamp === stamp && cached.byVersion && Array.isArray(cached.versions)) {
        memGuideIndex.set(abs, { stamp, data: cached })
        return cached
      }
    }
  } catch {}

  const byVersion = {}
  const versions = []
  // 逐主题隔离失败：一份 guide.md 读不到只丢它自己，不再连坐整版后续主题；
  // 失败清单进索引由消费方披露——「没读到」不能报成「本版无指南」。
  const unreadable = []
  for (const e of fs.readdirSync(guideRoot, { withFileTypes: true })) {
    if (!e.isDirectory() || !/^v?\d+\.\d+\.\d+/.test(e.name)) continue
    const versionDir = path.join(guideRoot, e.name)
    let hasGuide = false
    const guides = []
    let topics = null
    try { topics = fs.readdirSync(versionDir) } catch (err) { unreadable.push({ file: e.name, error: String(err?.code || err?.message || err) }) }
    if (topics) for (const topic of topics) {
      const guidePath = path.join(versionDir, topic, 'guide.md')
      if (!fs.existsSync(guidePath)) continue
      hasGuide = true
      try {
        const raw = fs.readFileSync(guidePath, 'utf8')
        const parsed = parseGuideMarkdown(raw)
        const anchors = extractAnchors(parsed.change, parsed.migration)
        if (!anchors.packages.length && !anchors.members.length && !anchors.codes.length) continue
        const idx = raw.split('\n').findIndex((l) => /^#\s+/.test(l.replace(/\r$/, '')))
        guides.push({ version: e.name, topic, guideFile: `${e.name}/${topic}/guide.md`, titleLine: idx >= 0 ? idx + 1 : null, ...parsed, anchors })
      } catch (err) { unreadable.push({ file: `${e.name}/${topic}/guide.md`, error: String(err?.code || err?.message || err) }) }
    }
    if (hasGuide) {
      versions.push(e.name)
      byVersion[e.name] = guides
    }
  }
  versions.sort((a, b) => compareVersions(a.replace(/^v/, ''), b.replace(/^v/, '')))
  const data = { stamp, versions, byVersion, ...(unreadable.length ? { unreadable } : {}) }
  memGuideIndex.set(abs, { stamp, data })
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
    const tmp = `${cacheFile}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
    fs.renameSync(tmp, cacheFile)
  } catch {}
  return data
}

export function loadGuides(guideRoot, version, { releasesDir = null } = {}) {
  const compiled = loadCompiledGuideIndex(guideRoot)
  if (compiled && Object.hasOwn(compiled.byVersion, version)) return compiled.byVersion[version]
  const relRoot = resolveReleasesDir(guideRoot, releasesDir)
  if (relRoot) {
    const relFile = path.join(relRoot, `${version.replace(/^v/, '')}.json`)
    if (fs.existsSync(relFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(relFile, 'utf8'))
        return parseReleaseNotesToGuides(data.body || data.text || '', version)
      } catch {}
    }
  }
  return []
}

/** 编译索引里读不到的指南清单（无则空数组）：消费方据此把「没读到」与「本版无指南」分开。 */
export function guideIndexUnreadable(guideRoot) {
  const compiled = loadCompiledGuideIndex(guideRoot)
  return compiled?.unreadable ?? []
}

export function listGuideVersions(guideRoot, { releasesDir = null } = {}) {
  const compiled = loadCompiledGuideIndex(guideRoot)
  const versions = new Set(compiled ? compiled.versions : [])
  const relRoot = resolveReleasesDir(guideRoot, releasesDir)
  if (relRoot && fs.existsSync(relRoot)) {
    try {
      for (const f of fs.readdirSync(relRoot)) {
        if (f.endsWith('.json') && /^\d+\.\d+\.\d+/.test(f)) versions.add(`v${f.slice(0, -5)}`)
      }
    } catch {}
  }
  return [...versions].sort((a, b) => compareVersions(a.replace(/^v/, ''), b.replace(/^v/, '')))
}
