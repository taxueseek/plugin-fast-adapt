// lib/standards.mjs —— 上游常设规则（10 条机械可判项）的机器检出层。
import path from 'node:path'
import { prepareLexicalView, NON_CALL_KEYWORDS } from './scanner.mjs'
import { readPackageJson } from './package-json.mjs'

const CODE = 0
const inCode = (mask, i) => mask[i] === CODE
const codeAt = (mask, i) => mask[i] === undefined || mask[i] === CODE
const normRel = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')

export const FUNC_PLUGIN_EXPORTS = ['name', 'inject', 'Config', 'apply']
export const VENDOR_UNSCOPED_PACKAGES = [
  'cordis', 'cosmokit', 'schemastery',
  '@cordisjs/plugin-loader', '@cordisjs/plugin-include', '@cordisjs/plugin-group',
  '@cordisjs/plugin-timer', '@cordisjs/plugin-hmr', '@cordisjs/plugin-logger-console',
]
export const WATERFALL_EVENTS = new Set([
  'agent/pre-step', 'agent/request-error', 'agent/request-finish', 'approval/request', 'compaction/summary-error',
  'connection/request', 'fs/delete-intent', 'fs/edit-intent', 'fs/write-intent',
  'llm/stream', 'system-prompt/assemble', 'tools/execute', 'tools/pre-execute', 'tools/post-execute',
])

export const STANDARDS_RULES = [
  { id: 'top-level-await', title: '模块顶层使用 await', upstream: 'docs/defensive-patterns/package-surface.zh.md#包模块不在模块顶层 await', severity: 'MEDIUM', priority: 'P1', rules: '包模块的异步工作在它调用的函数里启动，模块顶层不使用 `await`、`for await` 或 `await using`。', note: '机械判据：缩进为 0 的 `await` 语句。' },
  { id: 'loader-entry-shape', title: 'Loader 入口导出面不合规（多出第五个值导出或两种形态混用）', upstream: 'docs/defensive-patterns/package-surface.zh.md#插件包导出-loader-所需的东西', severity: 'HIGH', priority: 'P0', rules: '函数插件具名导出 `name`、`inject`、`Config`、`apply`，不加第五个值导出；服务插件默认导出服务类，两种形态不得混用。', note: '机械判据：入口文件的值导出集合（不含 type/interface）。' },
  { id: 'shared-state-no-owner', title: '共享状态没有所有者（全局旁路或模块级可变量被重赋值）', upstream: 'docs/defensive-patterns/general.zh.md#共享状态只有一个所有者', severity: 'HIGH', priority: 'P1', rules: '共享状态挂在服务或实例上，不使用 `globalThis.__X__` / `window.__X__` 旁路或被导出的模块级可变状态。', note: '机械判据：① `globalThis._X` / `window._X` 赋值；② 被导出的模块顶层 `let`/`var` 在函数体里被重赋值。' },
  { id: 'cross-package-relative-import', title: 'import 跨包伸进别的包的 src（绝对路径或相对路径）', upstream: 'docs/defensive-patterns/package-surface.zh.md#包只有两类且两类都是动态插件包', severity: 'MEDIUM', priority: 'P1', rules: '不以相对路径跨出插件根目录引用其他包，也不使用绑死本机布局的绝对路径 import。', note: '机械判据：import 说明符以 `/` 开头（排除浏览器同源静态路由）或 `../` 解析后落在插件根之外。' },
  { id: 'lifecycle-unpaired-resource', title: '外部生命周期资源未闭环注销（未在 dispose 中注销监听或清理定时器）', upstream: 'docs/defensive-patterns/general.zh.md#资源与生命周期', severity: 'HIGH', priority: 'P1', rules: '未受管的原生 `setInterval` / `process.on` 必须在插件 `dispose` 中释放，防止热重载泄漏。', note: '机械判据：调用 `process.on`/`addListener` 或原生 `setInterval` 且模块内无 `process.off`/`removeListener`/`clearInterval`/`dispose`。' },
  { id: 'vendor-rescope-unscoped', title: '上游 Vendored 依赖未加 @deepseek-ai/ 作用域（裸引用 cordis/schemastery 等）', upstream: 'docs/defensive-patterns/package-surface.zh.md#vendored-包改名', severity: 'HIGH', priority: 'P1', rules: 'cordis、schemastery、cosmokit 及 @cordisjs/plugin-* 须统一使用 `@deepseek-ai/` 作用域包名。', note: '机械判据：源码 import / declare module 命中未 rescoped 裸包名。' },
  { id: 'waterfall-missing-next', title: 'Waterfall 事件监听器未调用 next() 透传责任链', upstream: 'docs/defensive-patterns/general.zh.md#waterfall-责任链流水线', severity: 'HIGH', priority: 'P1', rules: 'Waterfall 扩展点监听器须调用 `next()` 或将 `next` 委托给下游函数，否则静默切断整条责任链。', note: '机械判据：取 `<ctx>.on("<waterfall>", <块体函数字面量>)` 配对花括号区间，区间内无代码区裸 `next(` 或实参委托。' },
  { id: 'llm-message-missing-source', title: '调用 llm.stream 构造的 assistant/tool 消息缺少 DSH MessageSource', upstream: 'docs/defensive-patterns/conversation-and-session.zh.md#llm-message-source', severity: 'HIGH', priority: 'P1', rules: '发往 `llm.stream()` 的 `assistant`/`tool` 消息须携带 `source`（`tool` 还需 `toolCallId`），否则适配器回放直接抛 `TypeError`。', note: '机械判据：模块图含 `llm.stream(` 时，检查同时含 `role`（assistant/tool）与 `content` 且无 `...` 展开与包级规范化的对象字面量。' },
  { id: 'llm-stream-chunk-field', title: '消费 llm.stream 的 text-delta/reasoning-delta 错读 .delta 而非 .text', upstream: 'docs/defensive-patterns/conversation-and-session.zh.md#llm-stream-chunk', severity: 'HIGH', priority: 'P1', rules: 'DSH `StreamChunk` 对 `text-delta`/`reasoning-delta` 的文本字段名是 `chunk.text` 而非 `chunk.delta`。', note: '机械判据：含 `llm.stream(` 模块内，`<v>.type === \'text-delta\'|\'reasoning-delta\'` 块读取 `<v>.delta` 且未读取 `<v>.text`。' },
  { id: 'cordis-event-options-boolean', title: 'ctx.on()/ctx.once() 第三参数传布尔字面量（Cordis EventOptions 不再接受简写）', upstream: 'docs/upgrade-guide/v0.4.0-alpha.1/cordis-event-options/guide.md', severity: 'HIGH', priority: 'P1', rules: 'DSH 0.4+（cordiverse/cordis#460）中 `ctx.on()` 与 `ctx.once()` 的第三参数仅接受 `EventOptions` 对象；传 `true` 请改为 `{ prepend: true }`，传 `false` 请直接省略。', note: '机械判据：代码区 `.(on|once)(arg1, arg2, true|false)` 顶层调用（配对括号切片，排除注释与字符串）。' },
]

const RULES_BY_ID = new Map(STANDARDS_RULES.map((r) => [r.id, r]))
const ruleMeta = (id) => {
  const m = RULES_BY_ID.get(id)
  if (!m) throw new Error(`未知常设规则 id: ${id}`)
  return m
}

function collectExportTargets(node, out) {
  if (!node) return
  if (typeof node === 'string') out.add(normRel(node))
  else if (typeof node === 'object') for (const v of Object.values(node)) collectExportTargets(v, out)
}

export function collectPackageScriptRoles(pkg) {
  const binFiles = new Set(), entryFiles = new Set()
  if (!pkg || typeof pkg !== 'object') return { binFiles, entryFiles }
  if (typeof pkg.bin === 'string') binFiles.add(normRel(pkg.bin))
  else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const v of Object.values(pkg.bin)) if (typeof v === 'string' && v.trim()) binFiles.add(normRel(v))
  }
  if (typeof pkg.main === 'string' && pkg.main.trim()) entryFiles.add(normRel(pkg.main))
  if (typeof pkg.exports === 'string') entryFiles.add(normRel(pkg.exports))
  else if (pkg.exports && typeof pkg.exports === 'object') {
    collectExportTargets(pkg.exports['.'], entryFiles)
    collectExportTargets(pkg.exports['./client'], entryFiles)
  }
  return { binFiles, entryFiles }
}

export function isStandaloneCliFile(relFile, source, roles) {
  const norm = normRel(relFile)
  return !roles.entryFiles.has(norm) && (roles.binFiles.has(norm) || /^#!.*\bnode\b/.test(source || ''))
}

// 测试文件不随插件装载，不进常设规则判据。2026-12-18 实录：dsh-pet 随包发布
// src/client/renderers/live2d/runtime.test.ts，测试里给 window.__dshPetLive2d 赋 mock 被判
// 两条 HIGH「共享状态没有所有者」，standards 0 分、整个插件判高危。按路径判：测试目录、
// *.test.* / *.spec.* 文件；分隔符两种写法都认（Windows 下 rel 是反斜杠）。
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|__mocks__|tests?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
export const isTestFile = (relFile) => TEST_FILE_RE.test(normRel(relFile))

export function collectEntryExports(code, mask, lineOf) {
  const values = [], typeOnly = []
  let hasDefault = false, m
  for (const hit of code.matchAll(/^[ \t]*export\s+default\b/gm)) if (inCode(mask, hit.index)) hasDefault = true
  for (const hit of code.matchAll(/\bexport\s+(?:type|interface)\s+([A-Za-z_$][\w$]*)/g)) if (inCode(mask, hit.index)) typeOnly.push(hit[1])
  for (const hit of code.matchAll(/\bexport\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
    if (inCode(mask, hit.index)) values.push({ name: hit[1], line: lineOf(hit.index) })
  }
  const listRe = /\bexport\s*(?:type\s*)?\{([^}]*)\}/g
  while ((m = listRe.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const isType = /\bexport\s+type\s*\{/.test(m[0])
    for (const raw of m[1].split(',')) {
      const part = raw.trim()
      if (!part) continue
      if (isType || part.startsWith('type ')) {
        const tn = part.replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim()
        if (tn) typeOnly.push(tn)
      } else {
        const name = (part.split(/\s+as\s+/).pop() || part).trim()
        if (/^[A-Za-z_$][\w$]*$/.test(name)) values.push({ name, line: lineOf(m.index) })
      }
    }
  }
  return { values, hasDefault, typeOnly }
}

function hasCodeMatch(code, mask, re) {
  re.lastIndex = 0
  let m
  while ((m = re.exec(code)) !== null) if (inCode(mask, m.index)) return true
  return false
}

function matchingDelim(code, mask, openIdx, openCh, closeCh) {
  let depth = 0
  for (let i = openIdx; i < code.length; i++) {
    if (!codeAt(mask, i)) continue
    if (code[i] === openCh) depth++
    else if (code[i] === closeCh && --depth === 0) return i
  }
  return null
}

function findEnclosingOpen(code, mask, baseOffset, pos, target) {
  let p = 0, b = 0, c = 0
  for (let i = pos - 1; i >= 0; i--) {
    if (!codeAt(mask, baseOffset + i)) continue
    const ch = code[i]
    if (ch === ')') p++
    else if (ch === ']') b++
    else if (ch === '}') c++
    else if (ch === '(') { if (target === '(' && !p && !b && !c) return i; if (p > 0) p-- }
    else if (ch === '[') { if (b > 0) b-- }
    else if (ch === '{') { if (target === '{' && !p && !b && !c) return i; if (c > 0) c-- }
  }
  return null
}

function findSharedStateWithoutOwner(lines) {
  const hits = [], code = lines.join('\n'), exported = new Set()
  for (const m of code.matchAll(/\bexport\s+(?:let|var)\s+([A-Za-z_$][\w$]*)/g)) exported.add(m[1])
  for (const m of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const raw of m[1].split(',')) {
      const n = (raw.trim().split(/\s+as\s+/).pop() || '').trim()
      if (/^[A-Za-z_$][\w$]*$/.test(n)) exported.add(n)
    }
  }
  const mutables = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(lines[i])
    if (m && exported.has(m[1])) mutables.push([m[1], i + 1, new RegExp(`(?:^|[^.\\w$])${m[1]}\\s*(?:=(?!=)|\\+=|-=|\\+\\+|--)` )])
  }
  // 一个没有所有者的共享状态只算一条：同一标识符的读、写、再写各记一行会把一处违规数成三条 HIGH
  // （2026-12-18 实录：dsh-client-ui-task-board 的 __dshTaskboardApplied 一处旁路记了 3 条，standards 扣到 55）。
  // 首个命中行留给定位，其余命中行并进 lines。
  const sideChannel = /\b(?:globalThis|window)\s*\.\s*(_[A-Za-z_$][\w$]*)\s*=/
  const byState = new Map()
  const record = (key, line, evidence, why) => {
    const prev = byState.get(key)
    if (prev) prev.lines.push(line)
    else byState.set(key, { line, lines: [line], evidence, why })
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const side = sideChannel.exec(line)
    if (side) record(`global:${side[1]}`, i + 1, line.trim(), '这是原文列出的全局旁路写法，所有者被藏进全局命名空间。')
    if (/^[ \t]/.test(line)) {
      for (const [name, declLine, re] of mutables) {
        if (re.test(line)) record(`module:${name}`, i + 1, line.trim(), `\`${name}\` 在第 ${declLine} 行声明为模块级可变，这里在函数体里写它——多个实例会共享同一份状态。改挂在服务或实例的字段上。`)
      }
    }
  }
  return [...byState.values()]
}

export function findUnpairedLifecycleResources(code, mask, lineOf) {
  const hits = []
  if (hasCodeMatch(code, mask, /\bdispose\b/g)) return hits
  const lines = code.split('\n')
  if (!hasCodeMatch(code, mask, /\bprocess\s*\.\s*(?:off|removeListener)\b/g)) {
    for (const m of code.matchAll(/\bprocess\s*\.\s*(?:on|addListener)\s*\(/g)) {
      if (!inCode(mask, m.index)) continue
      const line = lineOf(m.index)
      hits.push({ line, evidence: lines[line - 1]?.trim() || 'process.on(...)', why: '调用了全局 `process.on` / `process.addListener`，但未发现 `process.off`、`removeListener` 或 `dispose` 注销调用。热重载时会导致监听器重复常驻与内存泄漏。' })
    }
  }
  if (!hasCodeMatch(code, mask, /\bclearInterval\b/g)) {
    for (const m of code.matchAll(/(?:^|[^.\w$])setInterval\s*\(/g)) {
      const idx = m.index + m[0].indexOf('setInterval')
      if (!inCode(mask, idx)) continue
      const line = lineOf(idx)
      hits.push({ line, evidence: lines[line - 1]?.trim() || 'setInterval(...)', why: '调用了原生不受管的 `setInterval`，但未发现 `clearInterval` 或 `dispose` 清理逻辑。改用 `ctx.setInterval` 或在 `ctx.on(\'dispose\')` 中清理。' })
    }
  }
  return hits
}

export function findUnscopedVendorImports(code, mask, lineOf) {
  const hits = []
  for (const m of code.matchAll(/\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\bdeclare\s+module\s+['"]([^'"]+)['"]/g)) {
    if (!inCode(mask, m.index)) continue
    const pkg = m[1] || m[2] || m[3]
    if (VENDOR_UNSCOPED_PACKAGES.includes(pkg)) {
      hits.push({ line: lineOf(m.index), evidence: m[0], pkg, target: `@deepseek-ai/${pkg.replace('@cordisjs/plugin-', 'cordis-plugin-')}` })
    }
  }
  return hits
}

function bodyOpenBrace(code, mask, from, isArrow = false) {
  let depth = 0
  for (let i = from; i < code.length; i++) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '(' || ch === '[') depth++
    else if (ch === '{') {
      if (depth === 0) {
        if (!isArrow) return i
        return /=>\s*$/.test(code.slice(code.lastIndexOf('\n', i) + 1, i)) ? i : null
      }
      depth++
    } else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ';' && depth <= 0) return null
  }
  return null
}

function hasDelegatedNextArgument(bodySlice, bodyOffset, mask) {
  const subMask = mask.subarray(bodyOffset, bodyOffset + bodySlice.length)
  for (const hit of bodySlice.matchAll(/\bnext\b/g)) {
    if (!codeAt(mask, bodyOffset + hit.index)) continue
    const prev = bodySlice.slice(0, hit.index).match(/(\S)\s*$/)?.[1] || ''
    const next = bodySlice.slice(hit.index + 4).match(/^\s*(\S)/)?.[1] || ''
    if ((prev !== '(' && prev !== ',') || (next !== ',' && next !== ')')) continue
    const open = findEnclosingOpen(bodySlice, mask, bodyOffset, hit.index, '(')
    if (open === null) continue
    const before = bodySlice.slice(0, open).replace(/\s+$/, '')
    if (!before || !/[\w$\])]$/.test(before)) continue
    const word = before.match(/([A-Za-z_$][\w$]*)$/)?.[1]
    if (word && NON_CALL_KEYWORDS.has(word)) continue
    const close = matchingDelim(bodySlice, subMask, open, '(', ')')
    if (close === null) continue
    const after = bodySlice.slice(close + 1).trimStart()
    if (!after.startsWith('=>') && !after.startsWith('{')) return true
  }
  return false
}

export function findBooleanEventOptionsCalls(code, mask, lineOf) {
  const hits = [], lines = code.split('\n')
  const callRe = /\b(?:ctx|this\.ctx|context)\s*\.\s*(on|once)\s*\(/g
  for (const m of code.matchAll(callRe)) {
    if (!inCode(mask, m.index)) continue
    const openP = m.index + m[0].length - 1
    const closeP = matchingDelim(code, mask, openP, '(', ')')
    if (closeP === null) continue
    const topArgs = []
    let br = 0, pa = 0, bk = 0, segStart = openP + 1
    for (let i = openP + 1; i < closeP; i++) {
      if (!codeAt(mask, i)) continue
      const ch = code[i]
      if (ch === '{') br++; else if (ch === '}') br--
      else if (ch === '(') pa++; else if (ch === ')') pa--
      else if (ch === '[') bk++; else if (ch === ']') bk--
      else if (ch === ',' && !br && !pa && !bk) { topArgs.push(code.slice(segStart, i).trim()); segStart = i + 1 }
    }
    const lastArg = code.slice(segStart, closeP).trim()
    if (lastArg) topArgs.push(lastArg)
    if (topArgs.length === 3 && (topArgs[2] === 'true' || topArgs[2] === 'false')) {
      const line = lineOf(m.index), method = m[1], boolVal = topArgs[2]
      hits.push({
        line, method, boolVal,
        evidence: lines[line - 1]?.trim() || `ctx.${method}(..., ${boolVal})`,
        why: boolVal === 'true'
          ? `第三参数为布尔 \`true\`，在 DSH 0.4+ 运行时不再转为 \`prepend\` 且 TypeScript 报错；请改为 \`{ prepend: true }\`。`
          : `第三参数为布尔 \`false\`，在 DSH 0.4+ 中属非法 \`EventOptions\` 且无实际效果；请直接省略第三参数。`,
      })
    }
  }
  return hits
}

export function findBrokenWaterfallListeners(code, mask, lineOf) {
  const hits = [], lines = code.split('\n')
  const onRe = /\bon\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:async\s+)?(?:(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>|function\s*([A-Za-z_$][\w$]*)?\s*\()/g
  for (const m of code.matchAll(onRe)) {
    if (!inCode(mask, m.index) || !WATERFALL_EVENTS.has(m[1])) continue
    const isArrow = m[2] !== undefined || m[3] !== undefined
    let params, bodyStart
    if (isArrow) {
      params = m[2] ?? m[3]
      bodyStart = bodyOpenBrace(code, mask, m.index + m[0].lastIndexOf('=>') + 2, true)
    } else {
      const openP = m.index + m[0].length - 1, closeP = matchingDelim(code, mask, openP, '(', ')')
      if (closeP === null) continue
      params = code.slice(openP + 1, closeP)
      bodyStart = bodyOpenBrace(code, mask, closeP + 1)
    }
    if (bodyStart === null) continue
    const bodyEnd = matchingDelim(code, mask, bodyStart, '{', '}')
    if (bodyEnd === null) continue
    const hasNextParam = /(?:^|[,(\s])next\s*(?:[,)=:\s]|$)/.test(params)
    const bodyOffset = bodyStart + 1, bodySlice = code.slice(bodyOffset, bodyEnd)
    let hasDirect = false
    for (const h of bodySlice.matchAll(/\bnext\s*\(/g)) {
      if (codeAt(mask, bodyOffset + h.index) && (h.index === 0 || bodySlice[h.index - 1] !== '.')) { hasDirect = true; break }
    }
    if (hasDirect || (hasNextParam && hasDelegatedNextArgument(bodySlice, bodyOffset, mask))) continue
    const line = lineOf(m.index)
    hits.push({
      line, event: m[1], evidence: lines[line - 1]?.trim() || `ctx.on('${m[1]}', ...)`,
      why: hasNextParam
        ? '监听器形参收了 `next`，但函数体内没有调用或委托 `next`——流水线会在这一步静默停住，后续监听器与宿主默认行为都不再执行。'
        : '监听器的形参里没有 `next`——waterfall 扩展点的监听器必须接收并调用 `next()`，否则责任链在这里断开。',
    })
  }
  return hits
}

const LLM_STREAM_RE = /(?:\bllm\s*(?:\?\.)?\.\s*stream\s*\(|\.\s*get\s*\(\s*['"]llm['"]\s*\)\s*(?:\?\.)?\.\s*stream\s*\()/g
const hasLlmStreamCall = (code, mask) => hasCodeMatch(code, mask, LLM_STREAM_RE)
const hasRoleSourceNormalizer = (code, mask, role, kind) =>
  hasCodeMatch(code, mask, new RegExp(`\\.role\\s*===\\s*['"]${role}['"]`, 'g'))
  && hasCodeMatch(code, mask, new RegExp(`\\bsource\\s*:\\s*\\{[^{}]*\\bkind\\s*:\\s*['"]${kind}['"]`, 'g'))

function inspectTopLevelObjectProps(code, mask, openBrace, closeBrace) {
  const keys = new Map()
  let hasSpread = false, br = 0, pa = 0, bk = 0, segStart = openBrace + 1
  const flush = (segEnd) => {
    let s = segStart
    while (s < segEnd && /\s/.test(code[s])) s++
    if (s >= segEnd || !codeAt(mask, s)) return
    if (code.slice(s, s + 3) === '...') { hasSpread = true; return }
    const m = code.slice(s, segEnd).match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/)
    if (m) keys.set(m[1], m[2].trim())
  }
  for (let i = openBrace + 1; i < closeBrace; i++) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '{') br++; else if (ch === '}') br--
    else if (ch === '(') pa++; else if (ch === ')') pa--
    else if (ch === '[') bk++; else if (ch === ']') bk--
    else if (ch === ',' && !br && !pa && !bk) { flush(i); segStart = i + 1 }
  }
  flush(closeBrace)
  return { keys, hasSpread }
}

export function findLlmMessagesMissingSource(code, mask, lineOf, opts = {}) {
  const hits = [], seen = new Set(), lines = code.split('\n')
  for (const m of code.matchAll(/(?:^|[{,\s])role\s*:/g)) {
    const keyIdx = m.index + m[0].indexOf('role')
    if (!inCode(mask, keyIdx)) continue
    const open = findEnclosingOpen(code, mask, 0, keyIdx, '{')
    if (open === null || seen.has(open)) continue
    seen.add(open)
    const close = matchingDelim(code, mask, open, '{', '}')
    if (close === null) continue
    const { keys, hasSpread } = inspectTopLevelObjectProps(code, mask, open, close)
    if (hasSpread || !keys.has('role') || !keys.has('content')) continue
    const roleExpr = keys.get('role') || ''
    const isAsst = /['"]assistant['"]/.test(roleExpr), isTool = /['"]tool['"]/.test(roleExpr)
    if (!isAsst && !isTool) continue
    const line = lineOf(keyIdx), evidence = lines[line - 1]?.trim() || 'role: ...'
    if (isAsst && !keys.has('source') && !opts.hasAssistantNormalizer) {
      hits.push({ line, evidence, why: '构造了 `role: \'assistant\'` 的消息对象（含 `content`）但未提供 `source: { kind: \'model\', provider, model }`；DSH `LlmRuntime.forAdapter` 会直接读取 `message.source.replayState` 并抛出 `TypeError`。' })
    } else if (isTool && (!keys.has('source') || !keys.has('toolCallId')) && !opts.hasToolNormalizer) {
      const missing = [!keys.has('source') ? '`source`' : null, !keys.has('toolCallId') ? '`toolCallId`' : null].filter(Boolean).join(' 与 ')
      hits.push({ line, evidence, why: `构造了 \`role: 'tool'\` 的消息对象（含 \`content\`）但缺少 ${missing}；DSH \`dsh-llm\` 适配器序列化工具结果消息时依赖该字段。` })
    }
  }
  return hits
}

export function findWrongLlmStreamChunkFields(code, mask, lineOf) {
  const hits = [], lines = code.split('\n')
  for (const m of code.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:\?\.)?\.\s*type\s*===\s*['"](text-delta|reasoning-delta)['"]/g)) {
    if (!inCode(mask, m.index)) continue
    const v = m[1], line = lineOf(m.index)
    const win = lines.slice(line - 1, Math.min(lines.length, line + 4)).join('\n')
    if (new RegExp(`\\b${v}\\s*(?:\\?\\.)?\\.\\s*delta\\b`).test(win) && !new RegExp(`\\b${v}\\s*(?:\\?\\.)?\\.\\s*text\\b`).test(win)) {
      hits.push({ line, evidence: lines[line - 1]?.trim() || m[0], why: `消费 \`${m[2]}\` 分支读取了 \`${v}.delta\`，但 DSH \`StreamChunk\` 的实际字段是 \`${v}.text\`——这会导致流式输出静默为空。` })
    }
  }
  return hits
}

const OS_ABS_RE = /^\/(?:Users|home|root|tmp|var|private|opt|etc|usr|Volumes|mnt|data|srv|proc|sys|Applications|Library|System|abs|workspace|workspaces)\/|(?:^|\/)(?:src|packages|node_modules)\//

export function scanStandards(pluginDir, { files = null, entryFile = null, pkg = null } = {}) {
  const findings = [], scanned = files || []
  const roles = collectPackageScriptRoles(pkg || (pluginDir ? readPackageJson(pluginDir) : null))
  const push = (rule, file, line, extra = {}) => {
    const m = ruleMeta(rule)
    findings.push({ rule, dimension: 'standards', severity: m.severity, priority: m.priority, file, line, title: m.title, detail: m.rules, upstream: m.upstream, ...extra })
  }

  let entryRel = entryFile
    || ['lib/index.js', 'lib/index.mjs', 'src/index.ts', 'src/index.tsx', 'index.js'].find((c) => scanned.some((f) => f.file === c))
    || scanned.find((f) => /(?:^|\/)(?:lib|src|dist)?\/?index\.(?:js|mjs|cjs|ts|tsx)$/.test(f.file))?.file || null

  const prepared = scanned.filter((fe) => !isTestFile(fe.file)).map((fe) => ({ ...fe, _lex: fe.lexical || prepareLexicalView(fe.source) }))
  const pkgCallsLlm = prepared.some(({ _lex }) => hasLlmStreamCall(_lex.code, _lex.mask))
  const normAsst = pkgCallsLlm && prepared.some(({ _lex }) => hasRoleSourceNormalizer(_lex.code, _lex.mask, 'assistant', 'model'))
  const normTool = pkgCallsLlm && prepared.some(({ _lex }) => hasRoleSourceNormalizer(_lex.code, _lex.mask, 'tool', 'tool'))
  let exportNames = []

  for (const fe of prepared) {
    const { file, source, _lex: { code, mask, lineOf } } = fe
    const lines = code.split('\n')
    const standaloneCli = Boolean(fe.standaloneCli) || isStandaloneCliFile(file, source, roles)

    for (let i = 0; i < lines.length; i++) if (/^(?:await\s|for\s+await\s|await\s+using\s)/.test(lines[i])) push('top-level-await', file, i + 1)
    for (const h of findSharedStateWithoutOwner(lines)) push('shared-state-no-owner', file, h.line, { evidence: h.evidence, ...(h.lines.length > 1 ? { alsoLines: h.lines.slice(1) } : {}), detail: `${ruleMeta('shared-state-no-owner').rules} ${h.why}` })

    const isClient = /(?:^|\/)(?:client|web|ui)(?:\/|[-_.])|[-_.]client\.(?:m?js|cjs|tsx?)$/i.test(file)
    for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
      if (!inCode(mask, m.index)) continue
      const src = m[1] || m[2]
      if (!src) continue
      if (src.startsWith('/')) {
        if (!(isClient && !OS_ABS_RE.test(src) && /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(src))) push('cross-package-relative-import', file, lineOf(m.index), { evidence: src })
      } else if (src.startsWith('..')) {
        const rel = path.relative(pluginDir, path.resolve(pluginDir, path.dirname(file), src))
        if (rel.startsWith('..') || path.isAbsolute(rel)) push('cross-package-relative-import', file, lineOf(m.index), { evidence: src })
      }
    }

    // 独立进程脚本（shebang/bin 入口，或调用方标了 separateProcess 的 spawn 垫片）不装载进宿主：
    // 进程退出即释放，不存在热重载泄漏，生命周期配对规则对它不成立。
    if (!standaloneCli && !fe.separateProcess) {
      for (const h of findUnpairedLifecycleResources(code, mask, lineOf)) push('lifecycle-unpaired-resource', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('lifecycle-unpaired-resource').rules} ${h.why}` })
    }
    for (const h of findUnscopedVendorImports(code, mask, lineOf)) push('vendor-rescope-unscoped', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('vendor-rescope-unscoped').rules} 命中未 rescoped 的裸包名 \`${h.pkg}\`，建议迁移至 \`${h.target}\`。` })
    for (const h of findBrokenWaterfallListeners(code, mask, lineOf)) push('waterfall-missing-next', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('waterfall-missing-next').rules} 监听了 Waterfall 扩展点 \`${h.event}\`。${h.why}` })
    for (const h of findBooleanEventOptionsCalls(code, mask, lineOf)) push('cordis-event-options-boolean', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('cordis-event-options-boolean').rules} ${h.why}` })
    if (pkgCallsLlm) {
      for (const h of findLlmMessagesMissingSource(code, mask, lineOf, { hasAssistantNormalizer: normAsst, hasToolNormalizer: normTool })) {
        push('llm-message-missing-source', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('llm-message-missing-source').rules} ${h.why}` })
      }
    }
    if (hasLlmStreamCall(code, mask)) {
      for (const h of findWrongLlmStreamChunkFields(code, mask, lineOf)) push('llm-stream-chunk-field', file, h.line, { evidence: h.evidence, detail: `${ruleMeta('llm-stream-chunk-field').rules} ${h.why}` })
    }

    if (entryRel && file === entryRel) {
      const col = collectEntryExports(code, mask, lineOf)
      exportNames = col.values.map((v) => v.name)
      if (FUNC_PLUGIN_EXPORTS.every((n) => exportNames.includes(n))) {
        if (col.hasDefault) push('loader-entry-shape', file, 1, { evidence: 'export default', severity: 'HIGH', priority: 'P0', detail: `${ruleMeta('loader-entry-shape').rules} 本次在入口里同时看到具名导出与 \`export default\`，Loader 会按服务插件处理并丢掉具名那半边。` })
        for (const v of col.values.filter((x) => !FUNC_PLUGIN_EXPORTS.includes(x.name) && !/(?:Service|Error|Exception|Adapter)$/.test(x.name))) {
          push('loader-entry-shape', file, v.line, { evidence: `export ${v.name}`, severity: 'LOW', priority: 'P2', detail: `${ruleMeta('loader-entry-shape').rules} 本次多出的值导出是 \`${v.name}\`。若它只是同包测试或辅助逻辑，建议通过子路径导出或内部引用，保持最小包面。` })
        }
      }
    }
  }
  return { findings, scannedFiles: scanned.length, entry: entryRel, exportNames }
}

// LOW（如入口多余值导出，P2 建议优化）累计扣分封顶 20 分，防止单类 P2 项把 standards 压成 0 分，
// 与 HIGH（-15）/ MEDIUM（-8）拉开层次；HIGH/MEDIUM 仍不封顶。
export const MAX_LOW_STANDARDS_PENALTY = 20

export function standardsScore(findings) {
  let hiMed = 0, low = 0
  for (const f of findings) {
    if (f.severity === 'HIGH') hiMed += 15
    else if (f.severity === 'MEDIUM') hiMed += 8
    else low += 4
  }
  return Math.max(0, 100 - hiMed - Math.min(MAX_LOW_STANDARDS_PENALTY, low))
}
