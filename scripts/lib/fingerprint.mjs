// lib/fingerprint.mjs —— 目录内容指纹（递归路径 + mtime + size），缓存失效的唯一真源。
//
// 为什么不能只看顶层目录 mtime：修改 src/index.js 不会改变 src 目录 mtime，
// 旧 dirFingerprint 只取顶层目录 stat，导致 fleet 持久缓存把「改前通过」的结论
// 继续当成本轮结果（2026-12-14 实测：二次 fleet 仍 100 分 0 命中，直接 audit 94 分 2 阻断）。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SKIP_DIRS = new Set(['node_modules', '.git', '.trash', 'coverage', 'tmp', '.pfa-backup'])
const MAX_FILES = 4000

/**
 * 计算目录内容指纹：遍历文件清单（排序后）对 `rel\0mtimeMs\0size` 做 sha1。
 * 读不到目录返回 null（调用方按未命中处理，不伪造命中）。
 */
export function dirFingerprint(dir, { maxFiles = MAX_FILES } = {}) {
  if (!dir) return null
  const root = path.resolve(dir)
  let stat
  try { stat = fs.statSync(root) } catch { return null }
  if (!stat.isDirectory()) return null
  const rows = []
  let truncated = false
  const walk = (cur, depth) => {
    if (rows.length >= maxFiles) { truncated = true; return }
    let entries
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      if (rows.length >= maxFiles) { truncated = true; return }
      if (e.name.startsWith('.') || (e.isDirectory() && SKIP_DIRS.has(e.name))) continue
      const full = path.join(cur, e.name)
      let st
      try { st = fs.lstatSync(full) } catch { continue }
      const rel = path.relative(root, full).split(path.sep).join('/')
      if (st.isSymbolicLink()) { rows.push(`${rel}\0link\0${st.mtimeMs}`); continue }
      if (st.isDirectory()) { walk(full, depth + 1); continue }
      if (st.isFile()) rows.push(`${rel}\0${Math.trunc(st.mtimeMs)}\0${st.size}`)
    }
  }
  walk(root, 0)
  const hash = crypto.createHash('sha1').update(rows.join('\n')).digest('hex')
  return `${hash}:${rows.length}:${truncated ? 't' : 'f'}`
}

/** 指纹是否截断的唯一判据：截断指纹对排序靠后的文件不可见，消费方不得据此认定「未变化」。 */
export function isTruncatedFingerprint(fp) {
  return typeof fp === 'string' && fp.endsWith(':t')
}

/** 写入 JSON 到临时文件后 rename，避免并发读方看到半截内容。 */
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8')
  fs.renameSync(tmp, file)
}

/** 读 JSON，失败返回 null。 */
export function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}
