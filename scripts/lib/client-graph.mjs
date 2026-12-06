// client-graph.mjs —— 客户端半（dsh.client）声明/产物/名册三层就绪度判定。
import fs from 'node:fs'
import path from 'node:path'
import { readPackageJson } from './package-json.mjs'

export function readClientDecl(pkgName, manifest) {
  const decl = manifest?.dsh?.client
  if (decl === undefined) return null
  if (typeof decl !== 'object' || decl === null) return { invalid: `${pkgName} has a non-object dsh.client declaration` }
  if (typeof decl.platform !== 'string') return { invalid: `${pkgName} dsh.client.platform must be a string` }
  for (const f of ['inject', 'external']) {
    if (decl[f] !== undefined && (!Array.isArray(decl[f]) || decl[f].some((x) => typeof x !== 'string'))) {
      return { invalid: `${pkgName} dsh.client.${f} must be a string array` }
    }
  }
  if (decl.immediately !== undefined && typeof decl.immediately !== 'boolean') return { invalid: `${pkgName} dsh.client.immediately must be a boolean` }
  return { platform: decl.platform, inject: decl.inject ?? [], external: decl.external ?? [], immediately: decl.immediately === true }
}

export function clientExportPath(manifest) {
  const e = manifest?.exports?.['./client']
  if (typeof e === 'string') return e
  return e && typeof e === 'object' && typeof e.default === 'string' ? e.default : null
}

function profileDepManifests(profileDir) {
  const out = [], nm = path.join(profileDir, 'node_modules')
  let top = []
  try { top = fs.readdirSync(nm) } catch { return out }
  for (const name of top) {
    if (name.startsWith('.')) continue
    if (name.startsWith('@')) {
      try { for (const sub of fs.readdirSync(path.join(nm, name))) out.push([`${name}/${sub}`, path.join(nm, name, sub)]) } catch {}
    } else out.push([name, path.join(nm, name)])
  }
  return out
}

export function stripYamlConfigBlocks(text) {
  if (!text) return ''
  const out = []
  let cfgIndent = null
  for (const line of String(text).split('\n')) {
    if (/^\s*#/.test(line)) continue
    if (!line.trim()) { out.push(line); continue }
    const indent = line.match(/^\s*/)[0].length
    if (cfgIndent !== null) { if (indent > cfgIndent) continue; cfgIndent = null }
    if (/^\s*config:\s*(?:#.*)?$/.test(line)) { cfgIndent = indent; continue }
    out.push(line)
  }
  return out.join('\n')
}

export function overlayMountedNames(text) {
  const names = new Set()
  for (const block of stripYamlConfigBlocks(text).split(/(?=^\s*-\s)/m)) {
    const live = block.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    if (!/^\s*-\s/.test(live)) continue
    const header = live.split('\n').slice(0, 5).join('\n')
    for (const m of header.matchAll(/(?:name|id):\s*['"]?([\w@/.-]+)['"]?/g)) if (m[1] && m[1] !== 'insert') names.add(m[1])
  }
  return names
}

export function isDeliberateRosterInsert(text, pkgName) {
  const want = new Set([pkgName, pkgName.replace(/^@[^/]+\//, '')])
  const lines = text.split('\n').filter((l) => !/^\s*#/.test(l))
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*-\s*insert/.test(lines[i])) continue
    const indent = lines[i].match(/^\s*/)[0].length
    for (let j = i; j < lines.length; j++) {
      if (j > i && lines[j].trim() && lines[j].match(/^\s*/)[0].length <= indent) break
      const m = lines[j].match(/(?:name|id):\s*['"]?([\w@/.-]+)['"]?/)
      if (m && want.has(m[1])) return true
    }
  }
  return false
}

const PROFILE_ONLY_RE = /profileContext'\)\?\.name\s*!==\s*'([\w-]+)'/

export function profileOnlyPackages(bundleDirs) {
  const out = new Map()
  for (const dir of bundleDirs) {
    let text = ''
    try { text = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8') } catch { continue }
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const name = lines[i].match(/^\s*name:\s*['"]?(@[\w.-]+\/[\w.-]+)['"]?/)
      if (!name) continue
      for (let j = i + 1; j < lines.length && !/^\s*-\s/.test(lines[j]); j++) {
        const only = lines[j].match(PROFILE_ONLY_RE)
        if (/^\s*disabled:/.test(lines[j]) && only) out.set(name[1], only[1])
      }
    }
  }
  return out
}

export function collectRoster({ hostRoots = [], profileDir }) {
  const roster = new Map(), profileName = profileDir ? path.basename(profileDir) : null
  const builtinDirs = hostRoots.flatMap((r) => [path.join(r, '@deepseek-ai'), path.join(r, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai')])
  const onlyOn = profileOnlyPackages(builtinDirs.map((d) => path.join(d, 'dsh-web-app')))
  for (const scoped of builtinDirs) {
    let subs = []
    try { subs = fs.readdirSync(scoped) } catch { continue }
    for (const sub of subs) {
      if (sub === 'dsh' && scoped.endsWith('@deepseek-ai')) continue
      const decl = readClientDecl(`@deepseek-ai/${sub}`, readPackageJson(path.join(scoped, sub)))
      if (decl && !decl.invalid && decl.platform === 'web') {
        const only = onlyOn.get(`@deepseek-ai/${sub}`)
        if (!only || !profileName || only === profileName) roster.set(`@deepseek-ai/${sub}`, { source: 'host-builtin' })
      }
    }
  }
  if (!profileDir) return { roster, weak: new Map(), depNames: new Set(), bundles: [] }

  const bundles = readPackageJson(profileDir)?.dsh?.profile?.bundles
  const bundleList = Array.isArray(bundles) ? bundles : []
  const depNames = new Set(), webDeps = []
  for (const [name, dir] of profileDepManifests(profileDir)) {
    depNames.add(name)
    const decl = readClientDecl(name, readPackageJson(dir))
    if (decl && !decl.invalid && decl.platform === 'web') {
      if (bundleList.includes(name)) roster.set(name, { source: 'bundles' })
      else webDeps.push(name)
    }
  }
  let overlayText = ''
  try { overlayText = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8') } catch {}
  for (const name of overlayMountedNames(overlayText)) if (!roster.has(name)) roster.set(name, { source: 'overlay' })
  const weak = new Map()
  for (const name of webDeps) if (!roster.has(name)) weak.set(name, { source: 'dep-unmounted' })
  return { roster, weak, depNames, bundles: bundleList }
}

export function diagnoseClientHalf({ pluginDir, hostRoots = [], profiles = [] }) {
  const root = path.resolve(pluginDir)
  const manifest = readPackageJson(root)
  if (!manifest) return { checked: false, reason: '目标目录没有 package.json' }
  const pkgName = manifest.name || path.basename(root)
  const decl = readClientDecl(pkgName, manifest)
  if (decl === null) return { checked: true, package: pkgName, declared: false, verdict: 'OK', note: '无 dsh.client 声明（纯宿主半插件）' }
  if (decl.invalid) {
    return { checked: true, package: pkgName, declared: true, findings: [{ layer: 'declaration', severity: 'critical', code: 'client-decl-invalid', detail: decl.invalid }], verdict: 'ERROR' }
  }
  const findings = [], clientRel = clientExportPath(manifest)
  let bundleReady = false
  if (!clientRel) {
    findings.push({ layer: 'artifact', severity: 'critical', code: 'client-export-missing', detail: `${pkgName} 声明了 dsh.client 但 exports 没有 "./client"，合成器会报 client bundles not found` })
  } else {
    bundleReady = fs.existsSync(path.join(root, clientRel.replace(/^\//, '').replace(/^\.\//, '')))
    if (!bundleReady) findings.push({ layer: 'artifact', severity: 'critical', code: 'client-bundle-missing', detail: `客户端产物缺失：${clientRel}` })
  }
  const notes = decl.platform !== 'web' ? [`platform=${decl.platform}：web profile 与桌面 APP 不加载该客户端半（非失败）`] : []
  const perProfile = []
  for (const { name: profileName, dir: profileDir } of profiles) {
    const { roster, weak, depNames } = collectRoster({ hostRoots, profileDir })
    if (!depNames.has(pkgName)) { perProfile.push({ profile: profileName, installed: false }); continue }
    const entry = { profile: profileName, installed: true, deadInjects: [], weakInjects: [] }
    for (const target of decl.inject) {
      if (roster.has(target)) continue
      if (weak.has(target)) {
        entry.weakInjects.push(target)
        findings.push({ layer: 'roster', severity: 'info', profile: profileName, code: 'client-inject-unmounted-evidence', detail: `注入目标 ${target} 只有包存在证据、无挂载行证据（bundles/overlay 均无）；宿主若不自动挂载它，本插件客户端半会卡 loading` })
      } else {
        entry.deadInjects.push(target)
        findings.push({ layer: 'roster', severity: 'critical', profile: profileName, code: 'client-inject-dead', detail: `注入目标 ${target} 不在 ${profileName} 的客户端名册（宿主内置/bundles/overlay 均无，包也不在依赖里），客户端半必卡 loading` })
      }
    }
    perProfile.push(entry)
  }
  const verdict = findings.some((f) => f.severity === 'critical') ? 'ERROR' : findings.some((f) => f.severity === 'info') ? 'WARN' : 'OK'
  return { checked: true, package: pkgName, declared: true, platform: decl.platform, inject: decl.inject, bundleReady, findings, perProfile, notes, verdict }
}
