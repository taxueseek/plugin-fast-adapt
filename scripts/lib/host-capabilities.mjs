// 宿主能力探测：运行时能力从宿主包面读取，结果按 asar/host mtime+size 双层缓存（内存+磁盘）。
import fs from 'node:fs'
import path from 'node:path'
import { listAsarFiles, readAsarFile } from './desktop-app.mjs'
import { packageOnHost } from './host-scope.mjs'
import { satisfiesRange } from './scanner.mjs'
import { cacheRoot } from './cache-root.mjs'

const memCache = new Map()
const CLIENT_MOD_RE = /(?:\bid\s*:\s*|__ModuleLoader__\.load\(\{id\s*:\s*)["'`](@deepseek-ai\/dsh-client-[^"'`]+)["'`]|["'`](@deepseek-ai\/dsh-client-[^"'`]+)["'`]\s*:/g

const parseJson = (text) => {
  if (typeof text !== 'string') return null
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return null }
}
const asarPathOf = (appPath) => path.join(appPath, 'Contents', 'Resources', 'app.asar')

function probeStamp(hostInfo, appPath) {
  if (appPath) {
    try {
      const st = fs.statSync(asarPathOf(appPath))
      return `asar:${appPath}:${st.mtimeMs}:${st.size}`
    } catch { return null }
  }
  const loc = hostInfo?.location
  if (!loc) return null
  try {
    const st = fs.statSync(path.join(loc, 'package.json'))
    return `host:${loc}:${st.mtimeMs}:${st.size}`
  } catch { return null }
}

function hydrate(raw) {
  return { ...raw, clientStaticModules: new Set(raw.clientStaticModules || []) }
}

function readHostText(hostInfo, pkg, rel, appPath = null) {
  if (appPath) {
    return readAsarFile(asarPathOf(appPath), ['dsh', 'node_modules', '@deepseek-ai', String(pkg).replace(/^@deepseek-ai\//, ''), ...String(rel).split('/')])
  }
  const found = packageOnHost(pkg, hostInfo)
  if (found.status !== 'present') return null
  try { return fs.readFileSync(path.join(found.checkedWhere, rel), 'utf8') } catch { return null }
}

function listHostFiles(hostInfo, pkg, relDir, appPath = null) {
  if (appPath) {
    return listAsarFiles(asarPathOf(appPath), ['dsh', 'node_modules', '@deepseek-ai', String(pkg).replace(/^@deepseek-ai\//, ''), ...String(relDir).split('/')])
  }
  const found = packageOnHost(pkg, hostInfo)
  if (found.status !== 'present') return []
  const out = []
  const walk = (dir, prefix = '') => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(dir, e.name), rel)
      else if (e.isFile()) out.push(rel)
    }
  }
  walk(path.join(found.checkedWhere, relDir))
  return out.sort()
}

function detectReactMajor(range) {
  if (typeof range !== 'string' || !range.trim()) return null
  for (let m = 30; m >= 17; m -= 1) if (satisfiesRange(`${m}.99.0`, range)) return m
  return null
}

function probeClientStaticModules(hostInfo, appPath) {
  const modules = new Set()
  for (const file of listHostFiles(hostInfo, '@deepseek-ai/dsh-web-frontend', 'dist/assets', appPath)) {
    if (!file.endsWith('.js')) continue
    const text = readHostText(hostInfo, '@deepseek-ai/dsh-web-frontend', `dist/assets/${file}`, appPath)
    if (!text || !text.includes('@deepseek-ai/dsh-client-')) continue
    CLIENT_MOD_RE.lastIndex = 0
    let m
    while ((m = CLIENT_MOD_RE.exec(text)) !== null) modules.add(m[1] || m[2])
  }
  return modules
}

export function probeHostCapabilities(hostInfo, { appPath = null } = {}) {
  const stamp = probeStamp(hostInfo, appPath)
  if (stamp && memCache.has(stamp)) return hydrate(memCache.get(stamp))
  const cacheFile = path.join(cacheRoot(), 'host-capabilities-v1.json')
  if (stamp) {
    try {
      const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (disk?.[stamp]) {
        memCache.set(stamp, disk[stamp])
        return hydrate(disk[stamp])
      }
    } catch {}
  }

  const hostPkg = parseJson(readHostText(hostInfo, '@deepseek-ai/dsh', 'package.json', appPath))
  const nodeRange = typeof hostPkg?.engines?.node === 'string' && hostPkg.engines.node.trim() ? hostPkg.engines.node.trim() : null

  let reactRange = null
  let reactSource = null
  for (const pkgName of ['@deepseek-ai/dsh-web-frontend', '@deepseek-ai/dsh-client-test-runtime', '@deepseek-ai/dsh-client-web']) {
    const pkg = parseJson(readHostText(hostInfo, pkgName, 'package.json', appPath))
    const r = pkg && ['dependencies', 'devDependencies', 'peerDependencies'].map((f) => pkg[f]?.react).find((v) => typeof v === 'string' && v.trim())
    if (r) { reactRange = r; reactSource = pkgName; break }
  }

  const toolsText = readHostText(hostInfo, '@deepseek-ai/dsh-tools', 'lib/types/index.d.ts', appPath)
    ?? readHostText(hostInfo, '@deepseek-ai/dsh-tools', 'lib/index.js', appPath) ?? ''
  const clientStaticModules = probeClientStaticModules(hostInfo, appPath)
  const serial = {
    nodeRange,
    reactMajor: detectReactMajor(reactRange),
    reactRange,
    toolRegistry: {
      getAll: /\bgetAll\s*\(/.test(toolsText),
      include: /\binclude\s*\(/.test(toolsText),
      setRoot: /\bsetRoot\s*\(/.test(toolsText),
      restrict: /\brestrict\s*\(/.test(toolsText),
    },
    clientStaticModules: [...clientStaticModules],
    sources: {
      nodeRange: hostPkg ? '@deepseek-ai/dsh/package.json#engines.node' : null,
      reactRange: reactSource,
      toolRegistry: '@deepseek-ai/dsh-tools/lib/types/index.d.ts',
      clientStaticModules: '@deepseek-ai/dsh-web-frontend/dist/assets',
    },
  }

  if (stamp) {
    memCache.set(stamp, serial)
    try {
      let disk = {}
      try { disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {} } catch {}
      disk[stamp] = serial
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
      fs.writeFileSync(cacheFile, JSON.stringify(disk))
    } catch {}
  }
  return { ...serial, clientStaticModules }
}
