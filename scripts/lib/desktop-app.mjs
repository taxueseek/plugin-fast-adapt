// desktop-app.mjs —— 桌面 APP（DeepSeek Harness.app）asar 读取与崩溃报告解析（零依赖、带头表缓存）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cacheRoot } from './cache-root.mjs'

export const DEFAULT_APP_PATH = '/Applications/DeepSeek Harness.app'
export const DEFAULT_CRASH_DIR = path.join(os.homedir(), 'Library', 'Logs', 'DeepSeek Harness')
export const CRASH_REPORT_NAME = /^crash-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(host|web-boot|renderer|main)\.log$/

// 按 mtimeMs+size 缓存解析后的 asar 头表，避免同进程重复 JSON.parse 多 MB 文件表
const asarHeaderCache = new Map()

function statKey(file) {
  try {
    const st = fs.statSync(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

function readAsarHeader(asarPath) {
  const key = statKey(asarPath)
  const cached = key && asarHeaderCache.get(asarPath)
  if (cached && cached.key === key) return cached.value
  const fd = fs.openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    fs.readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(4)
    const jsonSize = head.readUInt32LE(12)
    const json = Buffer.alloc(jsonSize)
    fs.readSync(fd, json, 0, jsonSize, 16)
    const value = { headerSize, tree: JSON.parse(json.toString('utf8')) }
    if (key) asarHeaderCache.set(asarPath, { key, value })
    return value
  } finally {
    fs.closeSync(fd)
  }
}

export function readAsarFile(asarPath, segments) {
  const { headerSize, tree } = readAsarHeader(asarPath)
  let node = tree
  for (const seg of segments) {
    node = node?.files?.[seg]
    if (!node) return null
  }
  if (typeof node.size !== 'number' || node.offset === undefined) return null
  const fd = fs.openSync(asarPath, 'r')
  try {
    const body = Buffer.alloc(node.size)
    fs.readSync(fd, body, 0, node.size, 8 + headerSize + Number(node.offset))
    return body.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

export function listAsarFiles(asarPath, segments) {
  const { tree } = readAsarHeader(asarPath)
  let node = tree
  for (const seg of segments) {
    node = node?.files?.[seg]
    if (!node) return []
  }
  const out = []
  const walk = (cur, prefix) => {
    for (const [name, child] of Object.entries(cur?.files ?? {})) {
      const rel = prefix ? `${prefix}/${name}` : name
      if (child?.files) walk(child, rel)
      else if (typeof child.size === 'number') out.push(rel)
    }
  }
  walk(node, '')
  return out.sort()
}

export function listAsarDshPackages({ appPath = DEFAULT_APP_PATH } = {}) {
  const asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar')
  const skey = statKey(asarPath)
  if (!skey) return null
  const cacheKey = `pkgs|${asarPath}|${skey}`
  try {
    const disk = JSON.parse(fs.readFileSync(desktopCacheFile(), 'utf8'))
    if (Array.isArray(disk?.[cacheKey])) return new Set(disk[cacheKey])
  } catch {}
  try {
    const dshNm = readAsarHeader(asarPath).tree?.files?.dsh?.files?.node_modules?.files
    if (!dshNm) return null
    const pkgs = new Set()
    for (const name of Object.keys(dshNm['@deepseek-ai']?.files ?? {})) pkgs.add(`@deepseek-ai/${name}`)
    for (const dirName of Object.keys(dshNm['.pnpm']?.files ?? {})) {
      const inner = dshNm['.pnpm'].files[dirName]?.files?.node_modules?.files?.['@deepseek-ai']?.files
      if (inner) for (const name of Object.keys(inner)) pkgs.add(`@deepseek-ai/${name}`)
    }
    try {
      const file = desktopCacheFile()
      let disk = {}
      try { disk = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch {}
      disk[cacheKey] = [...pkgs]
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(disk))
    } catch {}
    return pkgs
  } catch {
    return null
  }
}

function desktopCacheFile() {
  return path.join(cacheRoot(), 'desktop-probe-v1.json')
}

export function probeDesktopApp({ appPath = DEFAULT_APP_PATH } = {}) {
  const asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar')
  const skey = statKey(asarPath)
  if (!skey) return null
  const cacheKey = `${asarPath}|${skey}`
  try {
    const disk = JSON.parse(fs.readFileSync(desktopCacheFile(), 'utf8'))
    if (disk?.[cacheKey]) return { ...disk[cacheKey] }
  } catch {}
  try {
    const app = JSON.parse(readAsarFile(asarPath, ['package.json']) ?? 'null')
    const host = JSON.parse(readAsarFile(asarPath, ['dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json']) ?? 'null')
    const res = { appPath, appVersion: app?.version ?? null, hostVersion: host?.version ?? null }
    try {
      const file = desktopCacheFile()
      let disk = {}
      try { disk = JSON.parse(fs.readFileSync(file, 'utf8')) || {} } catch {}
      disk[cacheKey] = res
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(disk))
    } catch {}
    return res
  } catch (err) {
    return { appPath, appVersion: null, hostVersion: null, error: String(err.message || err).slice(0, 200) }
  }
}

/** 读崩溃报告目录。目录不存在是常态（没崩过），其余失败才算「读不到」。 */
export function readCrashDir(crashDir = DEFAULT_CRASH_DIR) {
  try { return { names: fs.readdirSync(crashDir), error: null } }
  catch (err) { return { names: [], error: err?.code === 'ENOENT' ? null : (err?.code || String(err?.message || err)) } }
}

export function listCrashReports(crashDir = DEFAULT_CRASH_DIR, { limit = 5 } = {}) {
  const { names } = readCrashDir(crashDir)
  const files = names.filter((n) => CRASH_REPORT_NAME.test(n)).sort().reverse()
  return (limit ? files.slice(0, limit) : files).map((file) => ({ file, path: path.join(crashDir, file) }))
}

const SECTION_RE = /^--- (error|host diagnostic|renderer console)\b.*---$/

export function parseCrashReport(text, file = null) {
  const sections = { header: [], error: [], 'host diagnostic': [], 'renderer console': [] }
  let cur = 'header'
  for (const line of text.split('\n')) {
    const m = line.match(SECTION_RE)
    if (m) { cur = m[1]; continue }
    sections[cur].push(line)
  }
  const meta = {}
  for (const line of sections.header) {
    const m = line.match(/^([a-z][a-z ]*):\s*(.*)$/)
    if (m) meta[m[1].replace(/ /g, '')] = m[2]
  }
  const name = file?.match(CRASH_REPORT_NAME)
  const join = (k) => sections[k].join('\n').trim()
  const consoleText = join('renderer console')
  return {
    file,
    source: meta.source ?? name?.[2] ?? null,
    phase: meta.phase ?? null,
    time: meta.time ?? null,
    app: meta.app ?? null,
    errorText: join('error'),
    hostDiagnostic: sections['host diagnostic'].length ? join('host diagnostic') : null,
    rendererConsole: /^\(no error-level renderer console output/.test(consoleText) ? '' : consoleText,
  }
}
