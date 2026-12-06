// lib/backup.mjs —— 自动修补落盘前备份（codemod / fix-peer-deps / fleet-sweep 共用）。
import fs from 'node:fs'
import path from 'node:path'

export const BACKUP_DIR_NAME = '.pfa-backup'
export const NO_BACKUP = Object.freeze({ backupDir: '', backupFiles: [], backupRel: '' })
export const backupStamp = (now = new Date()) => now.toISOString().replace(/[:.]/g, '-')

export function createBackupDir(pluginDir, { now = new Date() } = {}) {
  const stamp = backupStamp(now)
  const backupDir = path.join(path.resolve(pluginDir), BACKUP_DIR_NAME, stamp)
  fs.mkdirSync(backupDir, { recursive: true })
  return { backupDir, backupRel: `${BACKUP_DIR_NAME}/${stamp}` }
}

export function backupFiles(pluginDir, backupDir, relPaths) {
  const root = path.resolve(pluginDir), done = []
  for (const rel of relPaths) {
    const src = path.join(root, rel)
    if (!fs.existsSync(src)) continue
    const dest = path.join(backupDir, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
    done.push(rel)
  }
  return done
}

export function backupBeforeWrite(pluginDir, relPaths, { now = new Date() } = {}) {
  const { backupDir, backupRel } = createBackupDir(pluginDir, { now })
  return { backupDir, backupFiles: backupFiles(pluginDir, backupDir, relPaths), backupRel }
}
