// lib/host-discovery.mjs —— 本机 DSH 宿主发现（唯一真源）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { readPackageJson } from './package-json.mjs'
export { readPackageJson }

const HOME = os.homedir()
const SPAWN_SHELL = process.platform === 'win32'
let globalRootsCache = null

export function candidateGlobalRoots({ platform = process.platform, env = process.env } = {}) {
  const simulated = platform !== process.platform || env !== process.env
  if (globalRootsCache && !simulated) return globalRootsCache
  const roots = [path.join(HOME, '.local', 'lib', 'node_modules'), '/usr/local/lib/node_modules', '/usr/lib/node_modules', '/opt/homebrew/lib/node_modules']
  if (env.PREFIX) roots.push(path.join(env.PREFIX, 'lib', 'node_modules'))
  if (env.npm_config_prefix) roots.push(path.join(env.npm_config_prefix, 'lib', 'node_modules'), path.join(env.npm_config_prefix, 'node_modules'))
  if (platform === 'win32' && env.APPDATA) roots.push(path.join(env.APPDATA, 'npm', 'node_modules'))
  try {
    const versions = path.join(env.NVM_DIR || path.join(HOME, '.nvm'), 'versions', 'node')
    if (fs.existsSync(versions)) for (const v of fs.readdirSync(versions)) roots.push(path.join(versions, v, 'lib', 'node_modules'))
  } catch {}
  if (!roots.some((r) => fs.existsSync(path.join(r, '@deepseek-ai')))) {
    try { const r = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', shell: SPAWN_SHELL }).trim(); if (r) roots.push(r) } catch {}
  }
  const result = [...new Set(roots.filter(Boolean))]
  if (!simulated) globalRootsCache = result
  return result
}

function findLocalDshInAncestors(startDir) {
  if (!startDir) return null
  let cur = path.resolve(startDir)
  for (let i = 0; i < 5; i++) {
    const cand = path.join(cur, 'node_modules', '@deepseek-ai', 'dsh')
    const pkg = readPackageJson(cand)
    if (pkg?.version) return { version: pkg.version, location: cand, source: 'local-ancestor-node_modules' }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export function resolveDshCliVersion({ timeout = 1500 } = {}) {
  const sep = process.platform === 'win32' ? ';' : ':'
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh']
  for (const dir of (process.env.PATH || '').split(sep)) {
    if (!dir) continue
    for (const name of names) {
      const cand = path.join(dir, name)
      try {
        if (!fs.existsSync(cand)) continue
        let cur = path.dirname(fs.realpathSync(cand))
        for (let i = 0; i < 3; i++) {
          const pkg = readPackageJson(cur)
          if (pkg?.name === '@deepseek-ai/dsh' && pkg?.version) return pkg.version
          const parent = path.dirname(cur)
          if (parent === cur) break
          cur = parent
        }
        break
      } catch {}
    }
  }
  try {
    const out = execFileSync('dsh', ['--version'], { encoding: 'utf8', shell: SPAWN_SHELL, timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return out.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? null
  } catch { return null }
}

export function findGlobalDsh(startDir = null) {
  const envPath = process.env.DSH_HOST_PATH || process.env.DSH_LOCATION
  if (envPath) {
    const pkg = readPackageJson(envPath)
    if (pkg?.version) return { version: pkg.version, location: path.resolve(envPath), source: 'env-override' }
  }
  const localHost = findLocalDshInAncestors(startDir || process.cwd())
  if (localHost) return localHost
  for (const root of candidateGlobalRoots()) {
    const dir = path.join(root, '@deepseek-ai', 'dsh')
    const pkg = readPackageJson(dir)
    if (pkg?.version) return { version: pkg.version, location: dir, source: 'node_modules' }
  }
  const cliVer = resolveDshCliVersion()
  return cliVer ? { version: cliVer, location: null, source: 'dsh --version' } : null
}
