// lib/scanner.mjs —— 词法扫描器、semver 范围判定与包/入口工具（零依赖）。
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const requireNodeModule = createRequire(import.meta.url)
const origEmitWarning = process.emitWarning
process.emitWarning = (w, ...rest) => {
  if ((typeof w === 'string' ? w : w?.message || '').includes('stripTypeScriptTypes')) return
  return origEmitWarning.call(process, w, ...rest)
}

export const CODE = 0
export const COMMENT = 1
export const STRING = 2

const REGEX_PRECEDING = new Set('=([,!&|?{};:+-*%^~<>'.split('').map((c) => c.charCodeAt(0)))
export const EXPRESSION_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else', 'case', 'yield', 'await', 'throw'])
export const NON_CALL_KEYWORDS = new Set(['if', 'else', 'while', 'for', 'catch', 'switch', 'function', 'with', 'return', 'throw', 'yield', 'await', 'typeof', 'void', 'delete', 'case'])

const isIdentCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36

function regexLiteralStart(src, index) {
  let i = index - 1
  while (i >= 0) {
    const c = src.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13) i--
    else break
  }
  if (i < 0) return true
  const c = src.charCodeAt(i)
  if (!isIdentCode(c)) return REGEX_PRECEDING.has(c)
  let start = i
  while (start > 0 && isIdentCode(src.charCodeAt(start - 1))) start--
  if (start > 0 && src.charCodeAt(start - 1) === 46) return false // obj.return / 2
  return EXPRESSION_KEYWORDS.has(src.slice(start, i + 1))
}

function regexLiteralEnd(src, start) {
  let i = start + 1
  let inClass = false
  for (const n = src.length; i < n; i++) {
    const c = src.charCodeAt(i)
    if (c === 92) { i++; continue }
    if (c === 91) inClass = true
    else if (c === 93) inClass = false
    else if (c === 47 && !inClass) return i
    else if (c === 10) return -1
  }
  return -1
}

export function maskSource(source) {
  const n = source.length
  const mask = new Uint8Array(n)
  let state = CODE
  let quote = 0 // charCode, or 1 for '*/'
  let i = 0
  while (i < n) {
    const c = source.charCodeAt(i)
    const next = i + 1 < n ? source.charCodeAt(i + 1) : 0
    if (state === CODE) {
      if (c === 47 && next === 47) { mask[i] = mask[i + 1] = COMMENT; i += 2; state = COMMENT; quote = 10; continue }
      if (c === 47 && next === 42) { mask[i] = mask[i + 1] = COMMENT; i += 2; state = COMMENT; quote = 1; continue }
      if (c === 47 && regexLiteralStart(source, i)) {
        const end = regexLiteralEnd(source, i)
        if (end !== -1) { i = end + 1; continue } // mask is zero-initialized (CODE)
      }
      if (c === 39 || c === 34 || c === 96) { mask[i] = STRING; i++; state = STRING; quote = c; continue }
      i++
    } else if (state === COMMENT) {
      if (quote === 10 && c === 10) { state = CODE; i++; continue }
      if (quote === 1 && c === 42 && next === 47) { mask[i] = mask[i + 1] = COMMENT; i += 2; state = CODE; continue }
      mask[i++] = COMMENT
    } else {
      if (c === 92) { mask[i] = STRING; if (i + 1 < n) mask[i + 1] = STRING; i += 2; continue }
      mask[i++] = STRING
      if (c === quote) state = CODE
    }
  }
  return mask
}

function unquote(s) {
  const c = s.charCodeAt(0)
  return s.length >= 2 && c === s.charCodeAt(s.length - 1) && (c === 39 || c === 34 || c === 96) ? s.slice(1, -1) : s
}

export function splitSource(source) {
  const mask = maskSource(source)
  const n = source.length
  const chunks = []
  const strings = []
  let hasComment = false
  let runStart = 0
  let strStart = -1
  for (let i = 0; i < n; i++) {
    const m = mask[i]
    if (m === COMMENT) {
      if (strStart !== -1) { strings.push({ value: unquote(source.slice(strStart, i)), index: strStart }); strStart = -1 }
      hasComment = true
      if (i > runStart) chunks.push(source.slice(runStart, i))
      let j = i + 1
      while (j < n && mask[j] === COMMENT) j++
      chunks.push(' '.repeat(j - i))
      i = j - 1
      runStart = j
    } else if (m === STRING) {
      if (strStart === -1) strStart = i
    } else if (strStart !== -1) {
      strings.push({ value: unquote(source.slice(strStart, i)), index: strStart })
      strStart = -1
    }
  }
  if (strStart !== -1) strings.push({ value: unquote(source.slice(strStart, n)), index: strStart })
  let code = source
  if (hasComment) {
    if (runStart < n) chunks.push(source.slice(runStart, n))
    code = chunks.join('')
  }
  return { code, strings, mask }
}

function buildLineStarts(src) {
  const starts = [0]
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}

function lineAtStarts(starts, index) {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= index) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

export const lineAt = (source, index) => lineAtStarts(buildLineStarts(source), index)

export function prepareLexicalView(source) {
  const { code, mask } = splitSource(source)
  const starts = buildLineStarts(source)
  return { code, mask, lineOf: (i) => lineAtStarts(starts, i) }
}

const IMPORT_RE = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g
const MEMBER_RE = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)\b/g
const CALL_RE = /\b([A-Za-z_$][\w$]*)\s*\(/g

const scanCache = new Map()

export function scanSource(source, { stripTypes = false } = {}) {
  if (!stripTypes && scanCache.has(source)) return scanCache.get(source)
  const prepared = stripTypes ? safeStrip(source) : source
  const { code, strings, mask } = splitSource(prepared)
  const starts = buildLineStarts(prepared)
  const lineOf = (i) => lineAtStarts(starts, i)
  const imports = []
  const memberAccess = []
  const calls = []
  let m

  IMPORT_RE.lastIndex = 0
  while ((m = IMPORT_RE.exec(code)) !== null) {
    if (mask[m.index] !== CODE) continue
    const mod = m[1] || m[2]
    if (!mod) continue
    imports.push({ source: mod, line: lineOf(m.index), kind: /^\s*(?:import|export)\s+type\b/.test(m[0]) ? 'type' : 'value' })
  }

  MEMBER_RE.lastIndex = 0
  const seenM = new Set()
  while ((m = MEMBER_RE.exec(code)) !== null) {
    if (mask[m.index] !== CODE) continue
    const chain = m[1]
    if (seenM.has(chain)) continue
    seenM.add(chain)
    const dot = chain.lastIndexOf('.')
    memberAccess.push({ object: chain.slice(0, dot), member: chain.slice(dot + 1), chain, line: lineOf(m.index) })
  }

  CALL_RE.lastIndex = 0
  const seenC = new Set()
  while ((m = CALL_RE.exec(code)) !== null) {
    if (mask[m.index] !== CODE) continue
    const name = m[1]
    if (NON_CALL_KEYWORDS.has(name) || seenC.has(name)) continue
    seenC.add(name)
    calls.push({ name, line: lineOf(m.index) })
  }

  const result = { imports, memberAccess, calls, strings: strings.map((s) => ({ value: s.value, line: lineOf(s.index) })) }
  Object.defineProperty(result, '_lexical', { value: { code, mask, lineOf }, enumerable: false })
  if (!stripTypes) {
    if (scanCache.size >= 128) scanCache.delete(scanCache.keys().next().value)
    scanCache.set(source, result)
  }
  return result
}

function safeStrip(source) {
  const { stripTypeScriptTypes } = requireNodeModule('node:module')
  if (typeof stripTypeScriptTypes !== 'function') {
    throw new Error(`类型剥离需要 Node 22.13+，当前是 ${process.version}。升级 Node，或不要开启 stripTypes（默认就是关闭的）。`)
  }
  try { return stripTypeScriptTypes(source, { mode: 'strip' }) } catch { return source }
}

// ── 版本与 semver 范围 ──────────────────────────────────────────────────────
export function parseVersion(v) {
  const cleaned = String(v).trim().replace(/^[=v\s]+/, '')
  const [core, pre] = cleaned.split('-')
  const [major = 0, minor = 0, patch = 0] = core.split('.').map((p) => Number.parseInt(p, 10) || 0)
  return { major, minor, patch, pre: pre || null, raw: cleaned }
}

function comparePre(a, b) {
  const as = a.split('.'), bs = b.split('.')
  for (let i = 0, n = Math.max(as.length, bs.length); i < n; i++) {
    const x = as[i], y = bs[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) { if (x !== y) return Number(x) < Number(y) ? -1 : 1 }
    else if (xn !== yn) return xn ? -1 : 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

export function compareVersions(a, b) {
  const va = typeof a === 'string' ? parseVersion(a) : a
  const vb = typeof b === 'string' ? parseVersion(b) : b
  for (const k of ['major', 'minor', 'patch']) if (va[k] !== vb[k]) return va[k] < vb[k] ? -1 : 1
  if (va.pre === vb.pre) return 0
  if (!va.pre) return 1
  if (!vb.pre) return -1
  return comparePre(va.pre, vb.pre)
}

export const isPrerelease = (v) => parseVersion(v).pre !== null
export const sameMajorMinor = (a, b) => { const va = parseVersion(a), vb = parseVersion(b); return va.major === vb.major && va.minor === vb.minor }

const caretUpper = (v) => v.major > 0 ? { major: v.major + 1, minor: 0, patch: 0, pre: null } : v.minor > 0 ? { major: 0, minor: v.minor + 1, patch: 0, pre: null } : { major: 0, minor: 0, patch: v.patch + 1, pre: null }
const hasX = (t) => t === undefined || t === 'x' || t === 'X' || t === '*'

function parseComparatorToken(token) {
  const m = token.match(/^(>=|<=|>|<|=|\^|~)?\s*v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!m) return null
  const [, op = '', maj, min, pat, pre = null] = m
  const base = { major: hasX(maj) ? 0 : Number(maj), minor: hasX(min) ? 0 : Number(min), patch: hasX(pat) ? 0 : Number(pat), pre }
  if (op === '' && (hasX(maj) || hasX(min) || hasX(pat))) {
    if (hasX(maj)) return [{ op: '>=', ver: { major: 0, minor: 0, patch: 0, pre: null } }]
    if (hasX(min)) return [{ op: '>=', ver: { ...base, minor: 0, patch: 0, pre: null } }, { op: '<', ver: { major: base.major + 1, minor: 0, patch: 0, pre: null } }]
    return [{ op: '>=', ver: { ...base, patch: 0, pre: null } }, { op: '<', ver: { major: base.major, minor: base.minor + 1, patch: 0, pre: null } }]
  }
  if (op === '^') return [{ op: '>=', ver: base }, { op: '<', ver: caretUpper(base) }]
  if (op === '~') return [{ op: '>=', ver: base }, { op: '<', ver: { major: base.major, minor: base.minor + 1, patch: 0, pre: null } }]
  if (op === '' || op === '=') return [{ op: '>=', ver: base }, { op: '<', ver: { major: base.major, minor: base.minor, patch: base.patch + 1, pre: null } }]
  return [{ op, ver: base }]
}

function comparatorSetSatisfies(v, set) {
  const norm = set.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').trim()
  if (!norm || norm === '*' || norm === 'x' || norm === 'X') return true
  const hyphen = norm.match(/^(\S+)\s+-\s+(\S+)$/)
  const comps = []
  for (const tok of hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : norm.split(/\s+/)) {
    const p = parseComparatorToken(tok)
    if (!p) return false
    comps.push(...p)
  }
  for (const { op, ver } of comps) {
    const cmp = compareVersions(v, ver)
    if ((op === '>=' && cmp < 0) || (op === '>' && cmp <= 0) || (op === '<=' && cmp > 0) || (op === '<' && cmp >= 0) || (op === '=' && cmp !== 0)) return false
  }
  if (v.pre !== null && !comps.some(({ ver }) => ver.pre !== null && ver.major === v.major && ver.minor === v.minor && ver.patch === v.patch)) return false
  return true
}

export function satisfiesRange(version, range) {
  if (typeof version !== 'string' || typeof range !== 'string') return false
  const v = parseVersion(version)
  return /^\d+\.\d+\.\d+/.test(v.raw) && range.split('||').some((b) => comparatorSetSatisfies(v, b))
}

// ── 包名、窗口与入口解析 ────────────────────────────────────────────────────
export const isDshPackage = (name) => typeof name === 'string' && name.startsWith('@deepseek-ai/')
export const isDshHostPackage = (name) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
export const packageBase = (name) => { const p = String(name).split('/'); return p.length > 1 ? `${p[0]}/${p[1]}` : p[0] }
export const peerFloor = (range) => (typeof range === 'string' ? range.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? null : null)

function compatFloor(compat = null, engines = null) {
  if (compat && typeof compat === 'object') {
    if (compat.dshReleases && typeof compat.dshReleases === 'object') {
      const verified = Object.entries(compat.dshReleases)
        .filter(([, c]) => c === 'compatible' || c === true)
        .map(([v]) => parseVersion(v))
        .sort(compareVersions)
      if (verified.length) return verified[verified.length - 1].raw
    }
    const r = peerFloor(compat.dsh)
    if (r) return r
  }
  return engines && typeof engines === 'object' ? peerFloor(engines.dsh) : null
}

export function computeWindow({ peers = {}, compatibility = null, engines = null, hostVersion = null, from = null, target = null }) {
  const floors = Object.entries(peers)
    .filter(([n]) => isDshHostPackage(n))
    .map(([, r]) => peerFloor(r))
    .filter(Boolean)
    .map(parseVersion)
    .sort(compareVersions)
  const compatVer = compatFloor(compatibility, engines)
  let local = from || floors[0]?.raw || compatVer || hostVersion
  let source = from ? 'flag' : floors.length ? 'peer' : compatVer ? 'compat' : 'host'
  let fallback = null
  if (local && target && compareVersions(local, target) > 0) {
    fallback = { rejectedFrom: local, to: hostVersion, reason: '窗口倒挂（起点高于终点），回退宿主版本' }
    local = hostVersion
    source = 'host'
  }
  return { local, target, source, fallback }
}

export function isPluginForm(pkg) {
  if (!pkg || typeof pkg !== 'object') return false
  if (pkg.dsh != null) return true
  return Object.keys({ ...pkg.peerDependencies, ...pkg.dependencies }).some(isDshPackage)
}

const stripDotSlash = (p) => String(p).replace(/^\.\//, '')

export function resolveEntryFile(pkg) {
  const exp = pkg?.exports
  if (typeof exp === 'string' && exp) return stripDotSlash(exp)
  if (exp && typeof exp === 'object') {
    const root = exp['.']
    if (typeof root === 'string' && root) return stripDotSlash(root)
    const picked = root && typeof root === 'object' ? (root.default ?? root.import ?? root.require ?? root.node) : null
    if (typeof picked === 'string' && picked) return stripDotSlash(picked)
  }
  return typeof pkg?.main === 'string' && pkg.main ? stripDotSlash(pkg.main) : 'lib/index.js'
}

export function pickExistingEntry(root, pkg, declaredEntry = resolveEntryFile(pkg)) {
  const list = [declaredEntry, typeof pkg?.main === 'string' ? pkg.main : null, 'lib/index.js'].filter(Boolean).map(stripDotSlash)
  return list.find((f) => fs.existsSync(path.join(root, f))) ?? list[0]
}

export function criticalHighCounts(findings = []) {
  const hits = (findings || []).filter((f) => ['critical', 'high'].includes(String(f?.severity || '').toLowerCase()))
  const keys = new Set(hits.map((f) => `${f.file ?? ''}\0${f.line ?? ''}\0${f.symbol ?? f.package ?? ''}`))
  return { unique: keys.size, entries: hits.length }
}

export const printJson = (payload) => process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
export const log = (msg) => process.stderr.write(`${msg}\n`)
