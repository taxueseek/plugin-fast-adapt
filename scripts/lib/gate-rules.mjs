// lib/gate-rules.mjs —— 出生证三条新增确定式硬门禁（清单合法性 / 命名投影 / 明文密钥）。
//
// 借鉴对象是官方 plugin-dev 的 validator 清单，但实现按本仓纪律改写：子代理口头复核
// 改为可执行检查，每条判据同时落 fixtures/ 夹具与账本一行。只在 write-gate 调用，
// 不进 run.mjs——升级适配的对象是已发布插件，清单与命名问题不该在升级扫描里重复判红；
// 出生证管的是「刚造出来能不能装」，扫描管的是「跟新版宿主还合不合」。
import fs from 'node:fs'
import path from 'node:path'
import { prepareLexicalView } from './scanner.mjs'

const KEBAB_RE = /^[a-z]([a-z0-9]*(-[a-z0-9]+)*)?$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SECRET_FILE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.yml', '.yaml'])
const SECRET_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.pfa-backup'])

// 明文密钥形态：只收「带前缀的高熵串」与「显式密钥赋值」，不收裸长串——
// 裸长串误报面太大（哈希、测试夹具、文档示例都会中招），本仓已有足够误报前科
// （references/heuristics.md 四条降噪规则就是为此而立）。形如 process.env.X 的
// 读取在代码区，赋值形没有字面密钥，不误报。
const SECRET_PATTERNS = [
  { id: 'sk-prefix', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, note: 'sk- 前缀密钥字面量' },
  { id: 'gh-prefix', re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, note: 'GitHub token 字面量' },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/g, note: 'AWS access key 字面量' },
  { id: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, note: '私钥头字面量' },
  { id: 'secret-assign', re: /\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|client[_-]?secret)\s*[:=]\s*['"][^'"\s]{8,}['"]/gi, note: '显式密钥赋值的明文字符串' },
]

function readJsonFile(file) {
  try { return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } }
  catch (err) { return { ok: false, error: err.message } }
}

/** 门禁一：.claude-plugin/plugin.json 清单合法性。没有该文件诚实跳过（DSH 原生插件不带此清单）。 */
export function checkPluginManifest(pluginRoot) {
  const file = path.join(pluginRoot, '.claude-plugin', 'plugin.json')
  if (!fs.existsSync(file)) return { gate: 'manifest', pass: true, skipped: true, detail: '无 .claude-plugin/plugin.json（DSH 原生插件形态），清单门跳过' }
  const rel = '.claude-plugin/plugin.json'
  const issues = []
  const parsed = readJsonFile(file)
  if (!parsed.ok) return { gate: 'manifest', pass: false, detail: `${rel} 不是合法 JSON：${parsed.error}` }
  const m = parsed.value
  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    return { gate: 'manifest', pass: false, detail: `${rel} 顶层必须是对象` }
  }
  if (typeof m.name !== 'string' || !KEBAB_RE.test(m.name)) {
    issues.push(`name 须为小写 kebab（实得 ${JSON.stringify(m.name) ?? '缺失'}）`)
  }
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) {
    issues.push(`version 须为语义版本 X.Y.Z（实得 ${JSON.stringify(m.version) ?? '缺失'}）`)
  }
  if ('description' in m && typeof m.description !== 'string') issues.push('description 若存在须为字符串')
  if ('author' in m && m.author !== null && typeof m.author !== 'object') issues.push('author 若存在须为对象')
  if (issues.length) return { gate: 'manifest', pass: false, detail: `${rel}：${issues.join('；')}` }
  return { gate: 'manifest', pass: true, detail: `${rel} 合法（name=${m.name}，version=${m.version}）` }
}

function walkRelFiles(root, exts) {
  const out = []
  const walk = (dir) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (SECRET_SKIP_DIRS.has(e.name) || e.name.startsWith('.trash')) continue
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (exts.has(path.extname(e.name).toLowerCase())) out.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  walk(root)
  return out.sort()
}

function entryExportShape(source) {
  // 入口值导出面：只为判「默认导出与具名 apply 混用」这一明确违规（loader-entry-shape 的 P0 面），
  // 不复刻全部允许集——llm-adapter 模板合法导出适配器类，严查允许集会误杀干净骨架。
  const { code, mask } = prepareLexicalView(source)
  const inCode = (i) => mask[i] === undefined || mask[i] === 0
  const values = new Set()
  let hasDefault = false
  for (const hit of code.matchAll(/^[ \t]*export\s+default\b/gm)) if (inCode(hit.index)) hasDefault = true
  for (const hit of code.matchAll(/\bexport\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
    if (inCode(hit.index)) values.add(hit[1])
  }
  for (const hit of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    if (!inCode(hit.index) || /^\s*export\s+type\b/.test(hit[0])) continue
    for (const part of hit[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) values.add(name)
    }
  }
  return { values, hasDefault }
}

function staticToolNames(source) {
  // 从代码区取 register({ name: '...' }) 字面工具名。返回与登记清单的差集由调用方判；
  // 入口里根本没有静态注册调用时返回 null（对账缺对象，归 smoke 门管，不在本门判红）。
  const { code, mask } = prepareLexicalView(source)
  const found = new Set()
  let sawRegister = false
  for (const hit of code.matchAll(/\bregister\s*\(/g)) {
    if (mask[hit.index] !== undefined && mask[hit.index] !== 0) continue
    sawRegister = true
    const nameHit = /\{\s*name\s*:\s*(['"])([^'"]+)\1/.exec(code.slice(hit.index, hit.index + 400))
    if (nameHit) found.add(nameHit[2])
  }
  return sawRegister ? found : null
}

function resolveGateEntry(pkg) {
  if (!pkg || typeof pkg !== 'object') return null
  const candidates = []
  if (typeof pkg.main === 'string') candidates.push(pkg.main)
  const collect = (v) => {
    if (typeof v === 'string') candidates.push(v)
    else if (v && typeof v === 'object') for (const x of Object.values(v)) collect(x)
  }
  if (pkg.exports && typeof pkg.exports === 'object') collect(pkg.exports['.'])
  for (const c of candidates) {
    const rel = String(c).replace(/^\.\//, '')
    if (rel && !rel.startsWith('../')) return rel
  }
  return null
}

/** 门禁二：命名投影一致性。naming 清单（登记面）与入口代码（实现面）必须对得上。
 *  判据收窄到骨架必然满足、漂移必然破坏的三点：包名登记一致、loaderId 合法、
 *  入口静态注册的工具名集合与登记一致（无静态注册时跳过该子项并在 detail 披露）。 */
export function checkNamingProjection(pluginRoot, pkg) {
  const manifestFile = path.join(pluginRoot, 'dsh-plugin.naming.json')
  if (!fs.existsSync(manifestFile)) return { gate: 'naming', pass: true, skipped: true, detail: '无 dsh-plugin.naming.json（未声明命名投影），命名门跳过' }
  const issues = []
  const parsed = readJsonFile(manifestFile)
  if (!parsed.ok) return { gate: 'naming', pass: false, detail: `dsh-plugin.naming.json 不是合法 JSON：${parsed.error}` }
  const manifest = parsed.value
  const names = manifest?.names
  if (names === null || typeof names !== 'object') {
    return { gate: 'naming', pass: false, detail: 'dsh-plugin.naming.json 缺 names 对象' }
  }
  for (const id of names.loaderIds ?? []) {
    if (typeof id !== 'string' || !KEBAB_RE.test(id)) issues.push(`loaderIds 含非 kebab 项：${JSON.stringify(id)}`)
  }
  if (pkg?.name && manifest?.plugin?.packageName && manifest.plugin.packageName !== pkg.name) {
    issues.push(`命名清单 packageName（${manifest.plugin.packageName}）与 package.json name（${pkg.name}）不一致`)
  }
  const entryRel = resolveGateEntry(pkg)
  if (!entryRel) {
    issues.push('package.json 找不到入口（main/exports），命名门无法对账')
    return { gate: 'naming', pass: false, detail: issues.join('；'), issues }
  }
  const entryAbs = path.join(pluginRoot, entryRel)
  if (!fs.existsSync(entryAbs)) {
    issues.push(`入口 ${entryRel} 不存在，无法对账命名投影（入口门已判红，此门同步判红并说明）`)
    return { gate: 'naming', pass: false, detail: issues.join('；'), issues }
  }
  const source = fs.readFileSync(entryAbs, 'utf8')
  const shape = entryExportShape(source)
  if (shape.hasDefault && (shape.values.has('name') || shape.values.has('apply'))) {
    issues.push(`入口 ${entryRel} 同时有默认导出与具名 name/apply，两种插件形态混用（loader-entry-shape 常设规则）`)
  }
  const declaredTools = Array.isArray(names.tools) ? names.tools.filter((t) => typeof t === 'string') : []
  const foundTools = staticToolNames(source)
  let toolNote = '入口无静态工具注册，工具对账跳过（归 smoke 门管）'
  if (foundTools !== null) {
    const missing = declaredTools.filter((t) => !foundTools.has(t))
    const undeclared = [...foundTools].filter((t) => !declaredTools.includes(t))
    if (missing.length) issues.push(`登记工具 ${missing.join('、')} 在入口 ${entryRel} 没有静态注册面`)
    if (undeclared.length) issues.push(`入口注册了未登记的工具 ${undeclared.join('、')}（命名清单未投影）`)
    if (!missing.length && !undeclared.length) toolNote = `工具对账一致（${foundTools.size} 个）`
  }
  if (issues.length) return { gate: 'naming', pass: false, detail: issues.join('；'), issues }
  return { gate: 'naming', pass: true, detail: `命名投影对账通过（${entryRel}；${toolNote}）` }
}

/** 门禁三：明文密钥扫描。命中给文件与行号，绝不回显密钥原文（只报形态 id 与长度）。 */
export function scanHardcodedSecrets(pluginRoot) {
  const hits = []
  let filesScanned = 0
  for (const rel of walkRelFiles(pluginRoot, SECRET_FILE_EXTS)) {
    const abs = path.join(pluginRoot, rel)
    let text
    try { text = fs.readFileSync(abs, 'utf8') } catch { continue }
    filesScanned++
    const lines = text.split('\n')
    for (let idx = 0; idx < lines.length && hits.length < 20; idx++) {
      const line = lines[idx]
      for (const p of SECRET_PATTERNS) {
        p.re.lastIndex = 0
        let m
        while ((m = p.re.exec(line)) !== null) {
          // secret-assign 命中时值可能来自环境变量模板（${...}），那是引用不是明文
          if (p.id === 'secret-assign' && m[0].includes('${')) continue
          hits.push({ file: rel, line: idx + 1, pattern: p.id, note: p.note, matchLength: m[0].length })
          if (hits.length >= 20) break
        }
        if (hits.length >= 20) break
      }
    }
    if (hits.length >= 20) break
  }
  return { hits, filesScanned }
}

export function checkHardcodedSecrets(pluginRoot) {
  const { hits, filesScanned } = scanHardcodedSecrets(pluginRoot)
  if (!hits.length) return { gate: 'secrets', pass: true, detail: `密钥扫描零命中（${filesScanned} 个文件）` }
  const first = hits[0]
  return {
    gate: 'secrets',
    pass: false,
    detail: `明文密钥 ${hits.length} 处，首处 ${first.file}:${first.line}（${first.note}，已脱敏不回显原文）`,
    hits,
  }
}
