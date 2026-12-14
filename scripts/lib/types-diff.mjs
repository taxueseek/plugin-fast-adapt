// lib/types-diff.mjs —— 宿主 .d.ts 与包导出面类型差分及虚拟指南合成引擎。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { prepareLexicalView, compareVersions } from './scanner.mjs'
import { cacheRoot } from './cache-root.mjs'
import { readPackageJsonStrict } from './package-json.mjs'

const signaturesDir = () => path.join(cacheRoot(), 'signatures')
export const synthesizedGuidesDir = () => path.join(cacheRoot(), 'synthesized-guides')

export function extractSymbolsFromDts(source) {
  const { code, mask, lineOf } = prepareLexicalView(source)
  const symbols = [], seen = new Set()
  let m
  const declRe = /\bexport\s+(?:declare\s+)?(?:async\s+)?(function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g
  while ((m = declRe.exec(code)) !== null) {
    if (mask[m.index] === 0 && !seen.has(m[2])) {
      seen.add(m[2])
      symbols.push({ name: m[2], kind: m[1].replace('*', ''), line: lineOf(m.index) })
    }
  }
  const listRe = /\bexport\s*\{([^}]*)\}/g
  while ((m = listRe.exec(code)) !== null) {
    if (mask[m.index] !== 0) continue
    for (const part of m[1].split(',')) {
      const item = part.trim()
      if (!item || item.startsWith('type ')) continue
      const exp = (item.split(/\s+as\s+/).pop() || item).trim()
      if (/^[A-Za-z_$][\w$]*$/.test(exp) && !seen.has(exp)) {
        seen.add(exp)
        symbols.push({ name: exp, kind: 'export', line: lineOf(m.index) })
      }
    }
  }
  return symbols
}

const dtsCandidates = (pkg) => [
  pkg.types, pkg.typings, pkg.exports?.['.']?.types, pkg.exports?.['.']?.import?.types,
  'index.d.ts', 'lib/index.d.ts', 'dist/index.d.ts',
  pkg.main ? pkg.main.replace(/\.(?:js|mjs|cjs)$/, '.d.ts') : null,
].filter(Boolean).map((p) => String(p).replace(/^\.\//, ''))

const exportSubpaths = (pkg) => pkg.exports && typeof pkg.exports === 'object' ? Object.keys(pkg.exports).filter((k) => k.startsWith('.')) : []

export function extractPackageSignature(pkgDir) {
  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) throw new Error(`package.json 不存在: ${pkgDir}`)
  const pkg = readPackageJsonStrict(pkgDir)
  let dtsFile = null
  for (const cand of [...dtsCandidates(pkg), 'src/index.ts', 'lib/index.js', 'index.js']) {
    const full = path.join(pkgDir, cand)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) { dtsFile = full; break }
  }
  let symbols = []
  if (dtsFile) { try { symbols = extractSymbolsFromDts(fs.readFileSync(dtsFile, 'utf8')) } catch {} }
  return {
    package: pkg.name || path.basename(pkgDir),
    version: pkg.version || '0.0.0',
    subpaths: exportSubpaths(pkg),
    dtsFile: dtsFile ? path.relative(pkgDir, dtsFile) : null,
    symbols,
  }
}

export function extractHostSignature(hostLocation) {
  const mainPkg = extractPackageSignature(hostLocation)
  const packages = { [mainPkg.package]: mainPkg }
  const nm = path.join(hostLocation, 'node_modules')
  if (fs.existsSync(nm)) {
    const scanDir = (dir, depth = 0) => {
      if (depth > 2) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if ((!e.isDirectory() && !e.isSymbolicLink()) || e.name.startsWith('.')) continue
        const full = path.join(dir, e.name)
        if (e.name.startsWith('@')) { scanDir(full, depth + 1); continue }
        if (fs.existsSync(path.join(full, 'package.json'))) {
          try { const sig = extractPackageSignature(full); packages[sig.package] = sig } catch {}
        }
      }
    }
    scanDir(nm)
  }
  return { version: mainPkg.version, packages, timestamp: Date.now() }
}

export function diffTypeSignatures(baseSig, targetSig) {
  const changes = [], basePkgs = baseSig?.packages || {}, targetPkgs = targetSig?.packages || {}
  for (const [pkgName, bPkg] of Object.entries(basePkgs)) {
    const tPkg = targetPkgs[pkgName]
    if (!tPkg) {
      changes.push({ type: 'REMOVED_PACKAGE', package: pkgName, severity: 'critical', priority: 'P0', description: `宿主包「${pkgName}」在目标版本 ${targetSig?.version || 'new'} 中已不复存在。` })
      continue
    }
    const tSubs = new Set(tPkg.subpaths || [])
    for (const sp of bPkg.subpaths || []) {
      if (!tSubs.has(sp)) changes.push({ type: 'REMOVED_SUBPATH', package: pkgName, subpath: sp, severity: 'critical', priority: 'P0', description: `包「${pkgName}」的导出子路径「${sp}」在新版本中已被移除。` })
    }
    const tSyms = new Set((tPkg.symbols || []).map((s) => s.name))
    for (const sym of bPkg.symbols || []) {
      if (!tSyms.has(sym.name)) changes.push({ type: 'REMOVED_SYMBOL', package: pkgName, symbol: sym.name, kind: sym.kind, severity: 'high', priority: 'P0', description: `导出符号「${sym.name}」已从包「${pkgName}」的类型定义中移除。` })
    }
  }
  return { fromVersion: baseSig?.version || 'unknown', toVersion: targetSig?.version || 'unknown', breakingCount: changes.filter((c) => c.priority === 'P0').length, changes }
}

export function synthesizeGuidesFromDiff(diff) {
  const version = diff.toVersion
  return diff.changes.map((ch, i) => {
    const isPackage = ch.type === 'REMOVED_PACKAGE'
    const isSubpath = ch.type === 'REMOVED_SUBPATH' && ch.subpath
    const isSymbol = ch.type === 'REMOVED_SYMBOL' && ch.symbol
    // 锚点必须与变更粒度对齐：只移除一个符号/子路径时把包名放进 packages，
    // 会让任何 import 该包保留符号的插件都被报成 critical 级「包已移除」（2026-12-14 实测误报）。
    const subSpec = isSubpath ? `${ch.package}${ch.subpath.replace(/^\.(?=\/)/, '')}` : null
    return {
      version,
      topic: `types-diff-${ch.package.replace(/[@/]/g, '-')}-${ch.symbol || (ch.subpath ? ch.subpath.replace(/[./]/g, '') : 'pkg')}`,
      guideFile: `types-diff/${version}.json#${i + 1}`,
      titleLine: i + 1,
      title: ch.description,
      description: ch.description,
      change: ch.description,
      migration: isSymbol
        ? `在版本 ${version} 中，${ch.package} 不再导出符号「${ch.symbol}」。请检查调用点并迁移至新符号。`
        : isSubpath
          ? `在版本 ${version} 中，${ch.package} 不再导出子路径「${ch.subpath}」。请改用公开导出子路径。`
          : `在版本 ${version} 中，${ch.package} 已不再提供。请移除该包引用并迁移至替代包。`,
      anchors: {
        packages: isPackage ? [ch.package] : isSubpath ? [subSpec] : [],
        members: isSymbol ? [ch.symbol] : [],
        codes: [],
      },
      virtual: true,
      source: 'types-diff',
    }
  })
}

export function saveCachedSignature(version, signature) {
  const dir = signaturesDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${version}.json`)
  fs.writeFileSync(file, JSON.stringify(signature, null, 2), 'utf8')
  return file
}

export function loadCachedSignature(version) {
  const file = path.join(signaturesDir(), `${version}.json`)
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function writeSynthesizedGuides(baseVersion, guides, opts = {}) {
  const rootDir = opts.rootDir || synthesizedGuidesDir()
  fs.mkdirSync(rootDir, { recursive: true })
  const file = path.join(rootDir, `${baseVersion}.json`)
  fs.writeFileSync(file, JSON.stringify({ from: baseVersion, to: guides[0]?.version ?? null, generatedAt: new Date().toISOString(), guides }, null, 2), 'utf8')
  return file
}

export function loadSynthesizedGuides(baseVersion, opts = {}) {
  if (!baseVersion) return []
  const file = path.join(opts.rootDir || synthesizedGuidesDir(), `${baseVersion}.json`)
  if (!fs.existsSync(file)) return []
  try {
    const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(payload?.guides)) return []
    if (opts.maxVersion && payload.to && compareVersions(payload.to, opts.maxVersion) > 0) return []
    return payload.guides
  } catch { return [] }
}

export function parseTarTextEntries(tarBuf) {
  const files = new Map()
  for (let offset = 0, len = tarBuf.length; offset + 512 <= len;) {
    const h = tarBuf.subarray(offset, offset + 512)
    if (h.every((b) => b === 0)) break
    const rawName = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const rawPrefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(h.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0
    const typeFlag = String.fromCharCode(h[156] || 48)
    const dataStart = offset + 512
    if ((typeFlag === '0' || typeFlag === '\0') && size > 0 && dataStart + size <= len) {
      const rel = (rawPrefix ? `${rawPrefix}/${rawName}` : rawName).replace(/^[^/]+\//, '')
      if (rel === 'package.json' || rel.endsWith('.d.ts')) files.set(rel, tarBuf.subarray(dataStart, dataStart + size).toString('utf8'))
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return files
}

function extractSinglePkgFromTarball(gzBuf, fallbackVersion = '0.0.0') {
  const files = parseTarTextEntries(zlib.gunzipSync(gzBuf))
  const pkgRaw = files.get('package.json')
  if (!pkgRaw) throw new Error('tarball 缺少 package.json')
  const pkg = JSON.parse(pkgRaw.replace(/^\uFEFF/, ''))
  let dtsFile = null, symbols = []
  for (const cand of dtsCandidates(pkg)) {
    if (files.has(cand)) { dtsFile = cand; symbols = extractSymbolsFromDts(files.get(cand)); break }
  }
  const pkgName = pkg.name || '@deepseek-ai/dsh', version = pkg.version || fallbackVersion
  return { pkg, entry: { package: pkgName, version, subpaths: exportSubpaths(pkg), dtsFile, symbols } }
}

export function extractSignatureFromTarballBuffer(gzBuf, { fallbackVersion = '0.0.0' } = {}) {
  const { entry } = extractSinglePkgFromTarball(gzBuf, fallbackVersion)
  return { version: entry.version, packages: { [entry.package]: entry }, source: 'npm-tarball', timestamp: Date.now() }
}

async function fetchNpmTarball(doFetch, pkgName, ver) {
  const metaRes = await doFetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName).replace('%40', '@')}/${ver}`, { signal: AbortSignal.timeout(15000) })
  if (!metaRes.ok) throw new Error(`npm registry 返回 ${metaRes.status}（${pkgName}@${ver}）`)
  const tarballUrl = (await metaRes.json())?.dist?.tarball
  if (!tarballUrl) throw new Error(`${pkgName}@${ver} 缺少 dist.tarball`)
  const tgzRes = await doFetch(tarballUrl, { signal: AbortSignal.timeout(30000) })
  if (!tgzRes.ok) throw new Error(`下载 tarball 失败 (${tgzRes.status}): ${tarballUrl}`)
  return Buffer.from(await tgzRes.arrayBuffer())
}

export async function fetchVersionSignatureFromNpm(version, { pkgName = '@deepseek-ai/dsh', fetcher = null, save = true, includeSubpackages = true, concurrency = 6, force = false } = {}) {
  const bare = String(version).replace(/^v/, '')
  if (!force) {
    const cached = loadCachedSignature(bare)
    if (cached) return { signature: cached, source: 'cache', savedFile: null }
  }
  const doFetch = fetcher || ((url, init) => fetch(url, init))
  const rootBuf = await fetchNpmTarball(doFetch, pkgName, bare)
  const { pkg: rootPkg, entry: rootEntry } = extractSinglePkgFromTarball(rootBuf, bare)
  const packages = { [rootEntry.package]: rootEntry }
  const subpackageErrors = []
  if (includeSubpackages && rootPkg?.dependencies) {
    const queue = Object.entries(rootPkg.dependencies)
      .filter(([name, spec]) => name.startsWith('@deepseek-ai/dsh-') && typeof spec === 'string')
      .map(([name, spec]) => [name, spec.replace(/^[\^~>=<\s]+/, '')])
      .filter(([, ver]) => /^\d+\.\d+\.\d+/.test(ver))
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (queue.length) {
        const [subName, subVer] = queue.shift()
        try {
          const buf = await fetchNpmTarball(doFetch, subName, subVer)
          const { entry } = extractSinglePkgFromTarball(buf, subVer)
          packages[entry.package] = entry
        } catch (err) { subpackageErrors.push({ package: subName, version: subVer, error: err?.message || String(err) }) }
      }
    })
    await Promise.all(workers)
  }
  const signature = { version: rootEntry.version, packages, source: 'npm-tarball', timestamp: Date.now() }
  return { signature, source: 'npm-tarball', savedFile: save ? saveCachedSignature(bare, signature) : null, ...(subpackageErrors.length ? { subpackageErrors } : {}) }
}
