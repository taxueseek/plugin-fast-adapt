// lib/proc-env.mjs —— 子进程 git 环境净化与链接安全删除。
import fs from 'node:fs'

const INDEXED_CONFIG_NAME = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/u

export function diagnoseGitConfigGroup(env = process.env) {
  const raw = env.GIT_CONFIG_COUNT
  if (raw === undefined) return { broken: false, count: null, missingKeys: [] }
  const count = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(count) || count < 0) return { broken: true, count: null, missingKeys: [] }
  const missingKeys = []
  for (let i = 0; i < count; i++) if (env[`GIT_CONFIG_KEY_${i}`] === undefined) missingKeys.push(`GIT_CONFIG_KEY_${i}`)
  return { broken: missingKeys.length > 0, count, missingKeys }
}

export function gitChildEnv(env = process.env) {
  const d = diagnoseGitConfigGroup(env)
  if (!d.broken) return { env, repaired: false, missingKeys: [] }
  const cleaned = Object.fromEntries(Object.entries(env).filter(([k]) => !INDEXED_CONFIG_NAME.test(k)))
  cleaned.GIT_CONFIG_COUNT = '0'
  return { env: cleaned, repaired: true, missingKeys: d.missingKeys }
}

export const cleanGitEnv = (env = process.env) => gitChildEnv(env).env

export function removeDirSafely(target) {
  let stat
  try { stat = fs.lstatSync(target) }
  catch (err) { return err?.code === 'ENOENT' ? { removed: false, kind: 'absent' } : { removed: false, kind: 'absent', error: err?.message || String(err) } }
  const kind = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'file'
  try {
    if (kind === 'dir') fs.rmSync(target, { recursive: true, force: true })
    else fs.unlinkSync(target)
    return { removed: true, kind }
  } catch (err) { return { removed: false, kind, error: err?.message || String(err) } }
}
