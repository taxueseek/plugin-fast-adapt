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
/** 每个符号最多展示几条证据。低于 NARROW_MAX 的符号存完整命中列表供段交集，高频词截断到 KEEP_FILES 并标 c:1（s5 起）。 */
export const KEEP_FILES = 8
const EVIDENCE_FILES = 5
const SAMPLE_PER_BUCKET = 50
const TOKEN = /[A-Za-z_$][A-Za-z0-9_$]+/g
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]+$/
/** 段交集的候选上限：超过它说明交集没起收窄作用，退回全扫（判据不变，只是慢）。 */
export const NARROW_MAX = 2000

export const isIdentifierToken = (s) => IDENTIFIER.test(String(s || ''))

/** 索引落盘位置：缓存根下 host-index/v<版本>.json.gz，文件名即用途与失效键。带 schema 后缀：旧索引与新索引形状不同，靠文件名隔开避免按旧指纹复用。
 *  s3：走软链包目录并记录读不到的文件——s2 及更早的索引在这些位置是静默少文件的，不能沿用。
 *  s4：命中列表不再截断到 KEEP_FILES，带点符号查询可以求段交集；去重键改目录级真实路径。
 *  s5：高于 NARROW_MAX 的高频词只留前 KEEP_FILES 条并标 c:1（压掉 65%+ 冗余 posting），并存 rootStamp 做两级快速新鲜度校验。 */
export const INDEX_SCHEMA_SUFFIX = '.s5'
export function indexFilePath(version, env = process.env) {
  return path.join(cacheSubdir('host-index', env), `v${String(version).replace(/^v/, '') || 'unknown'}${INDEX_SCHEMA_SUFFIX}.json.gz`)
}

/** 轻量根印记：只 stat 每个搜索根及其 package.json / node_modules / @deepseek-ai（约 10 次 stat，<1ms）。
 *  用于已安装宿主版本的快速新鲜度命中；发现变更或显式 --verify-index 时再走全量 24k 文件指纹校验。 */
export function fastRootStamp(roots) {
  const parts = []
  const statSig = (p) => {
    try { const s = fs.statSync(p); return `${Math.trunc(s.mtimeMs)}:${s.size}` } catch { return '-' }
  }
  for (const r of roots || []) {
    const abs = path.resolve(r)
    parts.push([
      abs,
      statSig(abs),
      statSig(path.join(abs, 'package.json')),
      statSig(path.join(abs, 'node_modules')),
      statSig(path.join(abs, 'node_modules', '@deepseek-ai')),
    ].join('|'))
  }
  return crypto.createHash('sha1').update(parts.join('\n')).digest('hex')
}

/**
 * 列出搜索范围内的索引文件。规则与旧扫描一致，只去掉两处截断：
 * 不限深度、不限文件数。同一绝对路径只算一次——三个搜索根互相包含，不去重会把命中数翻倍。
 *
 * 去重键用「目录真实路径 + 文件名」：目录级 realpath 每个目录只求一次，软链目录在 walk 入口
 * 已被 visitedDirs 拦下，因此同一条软链包挂在两个搜索根下时解析到同一个键。逐文件 realpath
 * 在 24221 个文件上多花约 300ms（本机实测 513ms → 220ms），而这 300ms 在 ensureHostIndex 的
 * 指纹校验里每次查询都要付一遍。同目录内两个不同名字不会误并——键里带文件名。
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
    // 目录级去重键：子目录沿父级真实路径传递，省掉逐文件 realpath
    const dirKey = real || dir
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (err) { unreadable.push({ dir: relOf(dir, rootIdx) || '.', error: String(err?.code || err?.message || err) }); return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    // 目录里出现软链文件时（pnpm 布局：包文件也是软链）改逐文件求真实路径——同一真实文件的
    // 两个名字（a.js 与 a-link.js）只有 realpath 认得出是同一份。普通目录没有软链文件，用
    // 「目录真实路径 + 文件名」的零成本键；同目录内名字不同必然是不同文件。
    const hasLinkedFile = entries.some((e) => e.isSymbolicLink() && !e.isDirectory())
    const fileKeyOf = (full, name) => {
      if (!hasLinkedFile) return path.join(dirKey, name)
      try { return fs.realpathSync(full) } catch { return path.join(dirKey, name) }
    }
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
      // 去重：普通目录零成本键，含软链文件的目录逐文件真实路径
      const key = fileKeyOf(full, e.name)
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
    rootStamp: fastRootStamp(roots),
    fingerprint: fingerprintOf(files), fileCount: files.length - unreadableFiles.length, symbolCount: symbols.size,
    extensions: [...INDEX_EXTENSIONS], maxFileBytes: MAX_FILE_BYTES, skipped, unreadable, unreadableFiles,
    files: files.map((f) => f.file), symbols: {},
  }
  // 高于 NARROW_MAX 的高频词（如 return/const/default/ctx）在段交集里不起收窄作用，只留 KEEP_FILES 条证据并标 c:1，
  // 避免 300 万+ 冗余 posting 拖慢每次 gunzip + JSON.parse；<= NARROW_MAX 的符号存完整命中列表供精确求交集（s5）。
  for (const [name, hits] of symbols) {
    index.symbols[name] = hits.length > NARROW_MAX
      ? { n: hits.length, f: hits.slice(0, KEEP_FILES), c: 1 }
      : { n: hits.length, f: hits }
  }
  return index
}

function pruneOldIndexSchemas(dir, version, keepBase) {
  const prefix = `v${String(version).replace(/^v/, '') || 'unknown'}`
  const oldRe = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\.s\\d+)?\\.json\\.gz$`)
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name !== keepBase && oldRe.test(name)) {
        try { fs.rmSync(path.join(dir, name), { force: true }) } catch {}
      }
    }
  } catch {}
}

export function saveHostIndex(index, env = process.env) {
  const file = indexFilePath(index.version, env)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(index), 'utf8')))
  fs.renameSync(tmp, file)
  pruneOldIndexSchemas(dir, index.version, path.basename(file))
  return file
}

export function loadHostIndex(version, env = process.env) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(indexFilePath(version, env))).toString('utf8')) } catch { return null }
}

const sameRoots = (a, b) => Array.isArray(a) && a.length === b.length && a.every((r, i) => path.resolve(r) === path.resolve(b[i]))
// 常驻进程（如 DSH 原生插件）内存缓存：按索引文件路径 + rootStamp 复用已反序列化的索引对象，
// 避免每次 dsh_fast_adapt_seams 重复 gunzipSync + JSON.parse（485ms → <2ms）。
const memIndexCache = new Map()
export function clearHostIndexMemoryCache() { memIndexCache.clear() }

/**
 * 拿一份可用索引：常驻进程先查内存缓存（<1ms），再查磁盘缓存（轻量 rootStamp 校验）；
 * stamp 变动或 verify=true 时再核对全量内容指纹，指纹不一致就重建。
 * persist=false 时只在内存里建，不落盘——自检与显式传入的假宿主走这条。
 * 构建失败直接抛，由调用方报 unknown，绝不报成「不存在」。
 */
export function ensureHostIndex({ roots, version = null, persist = false, verify = false, env = process.env }) {
  if (!roots?.length) throw new Error('没有宿主搜索根')
  if (persist && version) {
    const cacheKey = indexFilePath(version, env)
    const curStamp = fastRootStamp(roots)
    if (!verify) {
      const mem = memIndexCache.get(cacheKey)
      if (mem && sameRoots(mem.index.roots, roots) && mem.rootStamp === curStamp) {
        return { index: mem.index, source: 'memory-cache' }
      }
    }
    const cached = loadHostIndex(version, env)
    if (cached && sameRoots(cached.roots, roots)) {
      if (!verify && cached.rootStamp && cached.rootStamp === curStamp) {
        memIndexCache.set(cacheKey, { index: cached, rootStamp: curStamp })
        return { index: cached, source: 'cache' }
      }
      if (cached.fingerprint === fingerprintOf(listIndexFiles(roots).files)) {
        if (cached.rootStamp !== curStamp) {
          cached.rootStamp = curStamp
          try { saveHostIndex(cached, env) } catch {}
        }
        memIndexCache.set(cacheKey, { index: cached, rootStamp: curStamp })
        return { index: cached, source: 'cache' }
      }
    }
  }
  const index = buildHostIndex(roots, { version })
  if (persist && version) {
    try { saveHostIndex(index, env) } catch {}
    memIndexCache.set(indexFilePath(version, env), { index, rootStamp: index.rootStamp })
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

/** 段交集收窄：带点符号（`ctx.sessions`、`llm/stream`）没有整体索引键，但每段都是索引里的 token。
 *  先查每段是否存在（任一段零命中即整符号零命中），再仅对未截断段按集合从小到大求交集；
 *  若所有段都超过 NARROW_MAX 被截断，返回 null 退回全扫，判据不变、零假阴性。 */
function segmentCandidates(index, symbol) {
  const parts = symbol.split(/[^A-Za-z0-9_$]+/).filter((p) => isIdentifierToken(p) && p.length >= 3)
  if (parts.length < 2) return null
  const uncapped = []
  for (const p of parts) {
    const entry = index.symbols[p]
    // 某一段在任何文件里都没出现 → 整符号必然零命中
    if (!entry) return []
    if (!entry.c) uncapped.push(entry.f)
  }
  if (!uncapped.length) return null
  uncapped.sort((a, b) => a.length - b.length)
  let cand = uncapped[0]
  for (let k = 1; k < uncapped.length; k++) {
    const set = new Set(uncapped[k])
    cand = cand.filter((i) => set.has(i))
    if (!cand.length) return []
  }
  return cand
}

/** 非标识符查询（带点、带横线、单字符）。
 *
 * 先求段交集把候选压到极小，再只对候选跑整符号正则——交集为空直接判零命中，它等价于「至少一个
 * 段没在任何文件里出现」，不可能是整符号命中。段太短或交集仍大时退回全范围直扫，判据不变。
 * mode 恒为 direct-scan：收窄是实现细节，对外输出格式不变。
 */
function directScan(index, symbol, evidenceFiles) {
  const re = new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
  const evidence = []
  let hitFiles = 0
  const cand = segmentCandidates(index, symbol)
  const narrow = cand && cand.length <= NARROW_MAX ? cand : null
  const visit = (i) => {
    let text
    try { text = fs.readFileSync(absOf(index, i), 'utf8') } catch { return }
    if (!re.test(text)) return
    hitFiles++
    if (evidence.length < evidenceFiles) evidence.push({ file: index.files[i], abs: absOf(index, i), line: firstLineOf(index, i, symbol) })
  }
  if (narrow) for (const i of narrow) visit(i)
  else for (let i = 0; i < index.files.length; i++) visit(i)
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
