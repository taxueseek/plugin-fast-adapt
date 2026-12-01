// 宿主能力探测：版本号只用于官方升级指南窗口，运行时能力从宿主包面读取。
// 这样 Web/Desktop 错位、未来版本与跳过中间版本时，不需要为每个新版本补阈值。

import fs from 'node:fs'
import path from 'node:path'
import { listAsarFiles, readAsarFile } from './desktop-app.mjs'
import { packageOnHost } from './host-scope.mjs'
import { satisfiesRange } from './scanner.mjs'

function parseJson(text) {
  if (typeof text !== 'string') return null
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

function asarPathOf(appPath) {
  return path.join(appPath, 'Contents', 'Resources', 'app.asar')
}

function readHostText(hostInfo, packageName, relativePath, appPath = null) {
  if (appPath) {
    const bare = String(packageName).replace(/^@deepseek-ai\//, '')
    return readAsarFile(asarPathOf(appPath), [
      'dsh',
      'node_modules',
      '@deepseek-ai',
      bare,
      ...String(relativePath).split('/'),
    ])
  }
  const found = packageOnHost(packageName, hostInfo)
  if (found.status !== 'present') return null
  try {
    return fs.readFileSync(path.join(found.checkedWhere, relativePath), 'utf8')
  } catch {
    return null
  }
}

function readHostPackage(hostInfo, packageName, appPath = null) {
  return parseJson(readHostText(hostInfo, packageName, 'package.json', appPath))
}

function listHostFiles(hostInfo, packageName, relativeDir, appPath = null) {
  if (appPath) {
    const bare = String(packageName).replace(/^@deepseek-ai\//, '')
    return listAsarFiles(asarPathOf(appPath), [
      'dsh',
      'node_modules',
      '@deepseek-ai',
      bare,
      ...String(relativeDir).split('/'),
    ])
  }
  const found = packageOnHost(packageName, hostInfo)
  if (found.status !== 'present') return []
  const root = path.join(found.checkedWhere, relativeDir)
  const out = []
  const walk = (dir, prefix = '') => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel)
      else if (entry.isFile()) out.push(rel)
    }
  }
  walk(root)
  return out.sort()
}

function detectReactMajor(range) {
  if (typeof range !== 'string' || !range.trim()) return null
  for (let major = 30; major >= 17; major -= 1) {
    if (satisfiesRange(`${major}.99.0`, range)) return major
  }
  return null
}

function firstReactRange(pkg) {
  if (!pkg) return null
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const range = pkg[field]?.react
    if (typeof range === 'string' && range.trim()) return range
  }
  return null
}

function probeToolRegistry(hostInfo, appPath) {
  const text =
    readHostText(hostInfo, '@deepseek-ai/dsh-tools', 'lib/types/index.d.ts', appPath) ??
    readHostText(hostInfo, '@deepseek-ai/dsh-tools', 'lib/index.js', appPath) ??
    ''
  return {
    getAll: /\bgetAll\s*\(/.test(text),
    include: /\binclude\s*\(/.test(text),
    setRoot: /\bsetRoot\s*\(/.test(text),
    restrict: /\brestrict\s*\(/.test(text),
  }
}

function probeClientStaticModules(hostInfo, appPath) {
  const modules = new Set()
  const files = listHostFiles(hostInfo, '@deepseek-ai/dsh-web-frontend', 'dist/assets', appPath)
  for (const file of files) {
    if (!file.endsWith('.js')) continue
    const text = readHostText(hostInfo, '@deepseek-ai/dsh-web-frontend', `dist/assets/${file}`, appPath)
    if (!text) continue
    for (const match of text.matchAll(/\bid\s*:\s*["'`](@deepseek-ai\/dsh-client-[^"'`]+)["'`]/g)) {
      modules.add(match[1])
    }
    for (const match of text.matchAll(/__ModuleLoader__\.load\(\{id\s*:\s*["'`](@deepseek-ai\/dsh-client-[^"'`]+)["'`]/g)) {
      modules.add(match[1])
    }
    // 旧版前端 bundle 用模块表对象键注册，例如 "@deepseek-ai/dsh-client-store": NN。
    for (const match of text.matchAll(/["'`](@deepseek-ai\/dsh-client-[^"'`]+)["'`]\s*:/g)) {
      modules.add(match[1])
    }
  }
  return modules
}

export function probeHostCapabilities(hostInfo, { appPath = null } = {}) {
  const hostPackage = readHostPackage(hostInfo, '@deepseek-ai/dsh', appPath)
  const nodeRange = typeof hostPackage?.engines?.node === 'string' && hostPackage.engines.node.trim()
    ? hostPackage.engines.node.trim()
    : null

  let reactRange = null
  let reactSource = null
  for (const packageName of [
    '@deepseek-ai/dsh-web-frontend',
    '@deepseek-ai/dsh-client-test-runtime',
    '@deepseek-ai/dsh-client-web',
  ]) {
    reactRange = firstReactRange(readHostPackage(hostInfo, packageName, appPath))
    if (reactRange) {
      reactSource = packageName
      break
    }
  }

  return {
    nodeRange,
    reactMajor: detectReactMajor(reactRange),
    reactRange,
    toolRegistry: probeToolRegistry(hostInfo, appPath),
    clientStaticModules: probeClientStaticModules(hostInfo, appPath),
    sources: {
      nodeRange: hostPackage ? '@deepseek-ai/dsh/package.json#engines.node' : null,
      reactRange: reactSource,
      toolRegistry: '@deepseek-ai/dsh-tools/lib/types/index.d.ts',
      clientStaticModules: '@deepseek-ai/dsh-web-frontend/dist/assets',
    },
  }
}
