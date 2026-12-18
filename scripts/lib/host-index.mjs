// lib/host-index.mjs —— 宿主符号索引：每个宿主版本一份，符号 → 命中文件。
//
// 为什么需要它：seams 的宿主符号查询原本边走边扫，扫到 300 个文件或深度 4 就收工，
// 把「没扫到」报成「不存在」。2026-12-18 实测 defineTool 在宿主里命中上百个文件，
// 旧实现报 text-absent，一次适配会话因此手工 grep 同一问题 91 次。
// 索引一次扫完整个搜索范围，之后查询只读索引，命中给文件与行号证据。
//
// 边界四条，输出里必须如实带上：
//   1. 文本证据不是 API 契约——零命中只说明搜索范围内没有这个标识符。
//   2. 超过 2MB 的文件不进索引，跳过的清单记在 skipped 里。
//   3. 读不到的子目录记在 unreadable 里——有它时零命中只是「已扫范围内没有」，不是全量不存在。
//   4. 索引给标识符级增删与命中文件数变化；签名级改动仍由 types-diff 的 .d.ts 差分负责。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { cacheSubdir } from './cache-root.mjs'
import { SYMBOL_TEXT_PRESENCE } from './run-states.mjs'

export const INDEX_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.ts', '.json'])
export const MAX_FILE_BYTES = 2 * 1024 * 1024
/** 每个符号最多留几个命中文件——计数用 n 保全，证据用前 KEEP_FILES 个。 */
export const KEEP_FILES = 8
const EVIDENCE_FILES = 5
const SAMPLE_PER_BUCKET = 50
const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]+/g
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]+$/

export const isIdentifierToken = (s) => IDENTIFIER.test(String(s || ''))

/** 索引落盘位置：缓存根下 host-index/v<版本>.json.gz，文件名即用途与失效键。带 schema 后缀：旧索引与新索引形状不同，靠文件名隔开避免按旧指纹复用。
 *  s3：走软链包目录并记录读不到的文件——s2 及更早的索引在这些位置是静默少文件的，不能沿用。 */
export const INDEX_SCHEMA_SUFFIX = '.s3'
export function indexFilePath(version, env = process.env) {
  return path.join(cacheSubdir('host-index', env), `v${String(version).replace(/^v/, '') || 'unknown'}${INDEX_SCHEMA_SUFFIX}.json.gz`)
}

/**
 * 列出搜索范围内的索引文件。规则与旧扫描一致，只去掉两处截断：
 * 不限深度、不限文件数。同一绝对路径只算一次——三个搜索根互相包含，不去重会把命中数翻倍。
 */
export function listIndexFiles(roots) {
  const files = []
  const skipped = []
  // 子目录读不到时不静默跳过：收进 unreadable，零命中结论据此标注「范围不完整」，
  // 否则部分文件缺席会被报成符号不存在（与「没读到当没有」同一根因）。
  const unreadable = []
  const seen = new Set(), visitedDirs = new Set()
  const relOf = (full, rootIdx) => path.relative(roots[rootIdx], full).split(path.sep).join('/')
  const walk = (dir, rootIdx, isRoot) => {
    // 按真实路径防环：软链互相指回上级时同一目录只走一次
    let real
    try { real = fs.realpathSync(dir) } catch {}
    if (real && visitedDirs.has(real)) return
    if (real) visitedDirs.add(real)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (err) { unreadable.push({ dir: relOf(dir, rootIdx) || '.', error: String(err?.code || err?.message || err) }); return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const full = path.join(dir, e.name)
      let st = null, isDir = e.isDirectory(), isFile = e.isFile()
      if (e.isSymbolicLink()) {
        // pnpm 一类布局把包目录做成软链。readdirSync 的类型不跟软链，不处理的话整个包从索引里消失，
        // 里面的符号一律报「不存在」——同样属于没读到当没有。
        try { st = fs.statSync(full); isDir = st.isDirectory(); isFile = st.isFile() }
        catch (err) { unreadable.push({ dir: relOf(full, rootIdx), error: String(err?.code || err?.message || err) }); continue }
      }
      if (isDir) {
        if (e.name.startsWith('.')) continue
        if (e.name === 'node_modules' && !isRoot) continue
        walk(full, rootIdx, false)
        continue
      }
      if (!isFile || !INDEX_EXTENSIONS.includes(path.extname(e.name))) continue
      if (!st) { try { st = fs.lstatSync(full) } catch { continue } }
      // 去重按真实路径：同一条软链挂在两个搜索根下时，解析后的绝对路径不同、真实路径相同
      let key
      try { key = fs.realpathSync(full) } catch { continue }
      if (seen.has(key)) continue
      seen.add(key)
      const rel = relOf(full, rootIdx)
      if (st.size > MAX_FILE_BYTES) { skipped.push({ file: `${rootIdx}/${rel}`, size: st.size }); continue }
      files.push({ file: `${rootIdx}/${rel}`, abs: full, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) })
    }
  }
  roots.forEach((r, i) => walk(r, i, true))
  return { files, skipped, unreadable }
}

/** 内容指纹：路径 + mtime + size 的 sha1。本处不限文件数（24221 文件全量参与），与 lib/fingerprint.mjs 的 4000 上限约定不同，别混改。 */
export function fingerprintOf(files) {
  const rows = files.map((f) => `${f.file}\0${f.mtimeMs}\0${f.size}`).sort()
  return `${crypto.createHash('sha1').update(rows.join('\n')).digest('hex')}:${rows.length}`
}

export function buildHostIndex(roots, { version = null } = {}) {
  const { files, skipped, unreadable } = listIndexFiles(roots)
  const symbols = new Map()
  // 列到了却读不出内容的文件单独记：它们算进了 fileCount，不记的话「扫了 N 个文件」里有水分
  const unreadableFiles = []
  for (let i = 0; i < files.length; i++) {
    let text
    try { text = fs.readFileSync(files[i].abs, 'utf8') }
    catch (err) { unreadableFiles.push({ file: files[i].file, error: String(err?.code || err?.message || err) }); continue }
    const inFile = new Set()
    for (const m of text.matchAll(TOKEN)) inFile.add(m[0])
    for (const name of inFile) {
      const cur = symbols.get(name)
      if (cur) cur.push(i)
      else symbols.set(name, [i])
    }
  }
  const index = {
    version, builtAt: new Date().toISOString(), roots: [...roots],
    fingerprint: fingerprintOf(files), fileCount: files.length - unreadableFiles.length, symbolCount: symbols.size,
    extensions: [...INDEX_EXTENSIONS], maxFileBytes: MAX_FILE_BYTES, skipped, unreadable, unreadableFiles,
    files: files.map((f) => f.file), symbols: {},
  }
  for (const [name, hits] of symbols) index.symbols[name] = { n: hits.length, f: hits.slice(0, KEEP_FILES) }
  return index
}

export function saveHostIndex(index, env = process.env) {
  const file = indexFilePath(index.version, env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(index), 'utf8')))
  fs.renameSync(tmp, file)
  return file
}

export function loadHostIndex(version, env = process.env) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(indexFilePath(version, env))).toString('utf8')) } catch { return null }
}

const sameRoots = (a, b) => Array.isArray(a) && a.length === b.length && a.every((r, i) => path.resolve(r) === path.resolve(b[i]))

/**
 * 拿一份可用索引：命中缓存要先核对内容指纹，指纹不一致就重建。
 * persist=false 时只在内存里建，不落盘——自检与显式传入的假宿主走这条。
 * 构建失败直接抛，由调用方报 unknown，绝不报成「不存在」。
 */
export function ensureHostIndex({ roots, version = null, persist = false, env = process.env }) {
  if (!roots?.length) throw new Error('没有宿主搜索根')
  if (persist && version) {
    const cached = loadHostIndex(version, env)
    if (cached && sameRoots(cached.roots, roots) && cached.fingerprint === fingerprintOf(listIndexFiles(roots).files)) {
      return { index: cached, source: 'cache' }
    }
  }
  const index = buildHostIndex(roots, { version })
  if (persist && version) {
    try { saveHostIndex(index, env) } catch {}
    return { index, source: 'built' }
  }
  return { index, source: 'memory' }
}

function absOf(index, i) {
  const [rootIdx, ...rest] = index.files[i].split('/')
  return path.join(index.roots[Number(rootIdx)], ...rest)
}

function firstLineOf(index, i, symbol) {
  try {
    const text = fs.readFileSync(absOf(index, i), 'utf8')
    const re = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
    const lines = text.split('\n')
    for (let n = 0; n < lines.length; n++) if (re.test(lines[n])) return n + 1
  } catch {}
  return null
}

/** 非标识符查询（带点、带横线、单字符）索引答不了，退回全范围直扫，不给假阴性。 */
function directScan(index, symbol, evidenceFiles) {
  const re = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
  const evidence = []
  let hitFiles = 0
  for (let i = 0; i < index.files.length; i++) {
    let text
    try { text = fs.readFileSync(absOf(index, i), 'utf8') } catch { continue }
    if (!re.test(text)) continue
    hitFiles++
    if (evidence.length < evidenceFiles) evidence.push({ file: index.files[i], abs: absOf(index, i), line: firstLineOf(index, i, symbol) })
  }
  return {
    status: hitFiles > 0 ? SYMBOL_TEXT_PRESENCE.TEXT_PRESENT : SYMBOL_TEXT_PRESENCE.TEXT_ABSENT,
    hitFiles, evidence, mode: 'direct-scan',
  }
}

/** 查一个符号。命中给文件与行号证据，零命中给搜索范围规模，便于判断这个「无」有多硬。 */
export function querySymbol(index, symbol, { evidenceFiles = EVIDENCE_FILES } = {}) {
  const base = { filesScanned: index.fileCount, symbolCount: index.symbolCount, skippedFiles: index.skipped.length, ...(index.unreadable?.length ? { unreadableDirs: index.unreadable.length } : {}), ...(index.unreadableFiles?.length ? { unreadableFiles: index.unreadableFiles.length } : {}) }
  // 一个文件都没扫到时不报「不存在」——搜索根坏了和符号真不存在是两件事
  if (!index.fileCount) return { ...base, status: SYMBOL_TEXT_PRESENCE.UNKNOWN, hitFiles: 0, evidence: [], mode: 'empty-scope' }
  if (!isIdentifierToken(symbol)) return { ...base, ...directScan(index, symbol, evidenceFiles) }
  const entry = index.symbols[symbol]
  if (!entry) return { ...base, status: SYMBOL_TEXT_PRESENCE.TEXT_ABSENT, hitFiles: 0, evidence: [], mode: 'index' }
  // 证据带绝对路径：file 字段是「搜索根序号/相对路径」的内部编码（0/node_modules/…），读者得自己对 checkedWhere 才知道 0 是哪
  const evidence = entry.f.slice(0, evidenceFiles).map((i) => ({ file: index.files[i], abs: absOf(index, i), line: firstLineOf(index, i, symbol) }))
  return { ...base, status: SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, hitFiles: entry.n, evidence, mode: 'index' }
}

/** 两个版本的索引差分：新增、消失、命中文件数变化。三桶都给总数与样本，样本按影响面排序。 */
export function diffHostIndexes(fromIndex, toIndex, { sample = SAMPLE_PER_BUCKET } = {}) {
  const fromNames = new Set(Object.keys(fromIndex.symbols))
  const toNames = new Set(Object.keys(toIndex.symbols))
  const added = [], removed = [], scopeChanged = []
  for (const n of toNames) if (!fromNames.has(n)) added.push(n)
  for (const n of fromNames) if (!toNames.has(n)) removed.push(n)
  for (const n of toNames) {
    if (!fromNames.has(n)) continue
    const a = fromIndex.symbols[n].n, b = toIndex.symbols[n].n
    if (a !== b) scopeChanged.push({ symbol: n, fromFiles: a, toFiles: b })
  }
  const byFiles = (index) => (a, b) => (index.symbols[b].n - index.symbols[a].n) || a.localeCompare(b)
  const bucket = (names, index) => ({
    count: names.length,
    sample: [...names].sort(byFiles(index)).slice(0, sample).map((n) => ({ symbol: n, files: index.symbols[n].n })),
  })
  scopeChanged.sort((a, b) => (Math.abs(b.toFiles - b.fromFiles) - Math.abs(a.toFiles - a.fromFiles)) || a.symbol.localeCompare(b.symbol))
  return {
    from: { version: fromIndex.version, fileCount: fromIndex.fileCount, symbolCount: fromIndex.symbolCount, builtAt: fromIndex.builtAt },
    to: { version: toIndex.version, fileCount: toIndex.fileCount, symbolCount: toIndex.symbolCount, builtAt: toIndex.builtAt },
    added: bucket(added, toIndex),
    removed: bucket(removed, fromIndex),
    scopeChanged: { count: scopeChanged.length, sample: scopeChanged.slice(0, sample) },
    boundary: '标识符级增删与命中文件数变化；签名级改动看 types-diff 的 .d.ts 差分',
  }
}
