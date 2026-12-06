// lib/package-json.mjs —— package.json 读取唯一真源（统一剥 BOM 与三态探测）。
import fs from 'node:fs'
import path from 'node:path'
import { PKG_PROBE_STATUS } from './run-states.mjs'

const BOM = '\uFEFF'
const resolvePkgPath = (dir) => (path.basename(dir) === 'package.json' ? dir : path.join(dir, 'package.json'))

export const readTextStrippingBom = (file) => fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')

export function hasBom(file) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const b = Buffer.alloc(3)
      return fs.readSync(fd, b, 0, 3, 0) === 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf
    } finally { fs.closeSync(fd) }
  } catch { return false }
}

export function readPackageJson(dir) {
  try { return JSON.parse(readTextStrippingBom(resolvePkgPath(dir))) } catch { return null }
}

export function readPackageJsonStrict(dir) {
  const file = resolvePkgPath(dir)
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (err) { throw new Error(`读不到 ${file}：${err.message}`) }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) }
  catch (err) { throw new Error(`${file} 不是合法 JSON${text.startsWith(BOM) ? '（文件带 UTF-8 BOM，已剥离后仍解析失败）' : ''}：${err.message}`) }
}

export function probePackageJson(dir) {
  const file = resolvePkgPath(dir)
  if (!fs.existsSync(file)) return { status: PKG_PROBE_STATUS.MISSING, pkg: null, file, error: null, bom: false }
  const bom = hasBom(file)
  try { return { status: PKG_PROBE_STATUS.OK, pkg: JSON.parse(readTextStrippingBom(file)), file, error: null, bom } }
  catch (err) { return { status: PKG_PROBE_STATUS.CORRUPT, pkg: null, file, error: err.message, bom } }
}
