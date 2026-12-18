// lib/host-scope.mjs —— 宿主安装位路径与 package.json#exports 子路径解析。
import fs from 'node:fs'
import path from 'node:path'
import { HOST_PRESENCE } from './run-states.mjs'
import { readPackageJson } from './package-json.mjs'

const pkgExportsCache = new Map()

function readHostPackageExports(pkgDir) {
  if (pkgExportsCache.has(pkgDir)) return pkgExportsCache.get(pkgDir)
  const pkg = readPackageJson(pkgDir)
  const entry = pkg ? { hasExports: Object.prototype.hasOwnProperty.call(pkg, 'exports'), exports: pkg.exports } : { hasExports: false, exports: undefined }
  pkgExportsCache.set(pkgDir, entry)
  return entry
}

export function matchExportsSubpath(exportsField, subpath) {
  if (exportsField == null) return { exported: true, matchedKey: null, publicSubpaths: [] }
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return { exported: subpath === '.', matchedKey: subpath === '.' ? '.' : null, publicSubpaths: ['.'] }
  }
  if (typeof exportsField !== 'object') return { exported: false, matchedKey: null, publicSubpaths: [] }
  const keys = Object.keys(exportsField)
  if (!keys.some((k) => k.startsWith('.'))) return { exported: subpath === '.', matchedKey: subpath === '.' ? '.' : null, publicSubpaths: ['.'] }
  const publicSubpaths = keys.filter((k) => k.startsWith('.') && exportsField[k] !== null)
  if (Object.prototype.hasOwnProperty.call(exportsField, subpath)) {
    return { exported: exportsField[subpath] !== null, matchedKey: exportsField[subpath] !== null ? subpath : null, publicSubpaths }
  }
  for (const pat of keys.filter((k) => k.startsWith('.') && k.includes('*')).sort((a, b) => b.indexOf('*') - a.indexOf('*'))) {
    const star = pat.indexOf('*'), pre = pat.slice(0, star), suf = pat.slice(star + 1)
    if (subpath.startsWith(pre) && subpath.endsWith(suf) && subpath.length >= pre.length + suf.length) {
      return { exported: exportsField[pat] !== null, matchedKey: exportsField[pat] !== null ? pat : null, publicSubpaths }
    }
  }
  return { exported: false, matchedKey: null, publicSubpaths }
}

export function resolvePackageSubpathOnHost(specifier, hostInfo) {
  const raw = String(specifier || ''), parts = raw.split('/')
  const pkgBase = raw.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  const rest = (raw.startsWith('@') ? parts.slice(2) : parts.slice(1)).join('/')
  const subpath = rest ? `./${rest}` : '.'
  const baseCheck = packageOnHost(pkgBase, hostInfo)
  if (baseCheck.status !== HOST_PRESENCE.PRESENT || subpath === '.') return { ...baseCheck, pkgBase, subpath, reason: null, publicSubpaths: [] }
  const { hasExports, exports: exportsField } = readHostPackageExports(baseCheck.checkedWhere)
  if (!hasExports) return { ...baseCheck, pkgBase, subpath, reason: null, publicSubpaths: [] }
  const matched = matchExportsSubpath(exportsField, subpath)
  if (!matched.exported) {
    return { status: HOST_PRESENCE.ABSENT, checkedWhere: path.join(baseCheck.checkedWhere, 'package.json'), pkgBase, subpath, reason: 'subpath-not-exported', publicSubpaths: matched.publicSubpaths }
  }
  return { status: HOST_PRESENCE.PRESENT, checkedWhere: baseCheck.checkedWhere, pkgBase, subpath, matchedKey: matched.matchedKey, reason: null, publicSubpaths: matched.publicSubpaths }
}

function hostScopes(hostInfo) {
  if (!hostInfo?.location) return []
  const pkgDir = hostInfo.location, scope = path.dirname(path.dirname(pkgDir))
  return [...new Set([path.join(pkgDir, 'node_modules', '@deepseek-ai'), path.join(scope, '@deepseek-ai')])].filter((d) => fs.existsSync(d))
}

export function packageOnHost(pkgName, hostInfo) {
  const scopes = hostScopes(hostInfo)
  if (!scopes.length) return { status: HOST_PRESENCE.UNKNOWN, checkedWhere: null }
  const bare = String(pkgName).replace(/^@deepseek-ai\//, '')
  for (const scope of scopes) {
    const dir = path.join(scope, bare)
    if (fs.existsSync(path.join(dir, 'package.json'))) return { status: HOST_PRESENCE.PRESENT, checkedWhere: dir }
  }
  return { status: HOST_PRESENCE.ABSENT, checkedWhere: path.join(scopes[0], bare) }
}

/** asar/scope 包集合的成员判断。归属层产出是 Set，但跨 worker 消息或外部 JSON 入参可能退化成数组，
 *  只认 Set.has 会让审计直接抛 TypeError（2026-12-18 fleet 37 条假 CRITICAL 实录）。 */
export function hasHostPackage(collection, pkgName) {
  if (!collection) return false
  if (typeof collection.has === 'function') return collection.has(pkgName)
  if (typeof collection.includes === 'function') return collection.includes(pkgName)
  return false
}

export const symbolSearchRoots = (hostInfo) => (hostInfo?.location ? [hostInfo.location, ...hostScopes(hostInfo)] : [])
