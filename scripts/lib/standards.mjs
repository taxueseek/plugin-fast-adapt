// lib/standards.mjs —— 上游常设规则的机器检出层。
//
// 为什么需要它：本技能原先只有「随版本变的破坏性变更」这一条检测线，
// 而 docs/defensive-patterns/ 里那层「任何时候都成立」的硬要求只能靠人工核对。
// 2026-11-05 的复盘把缺口说清了——一份插件可以通过全部升级指南扫描，仍然违反
// 常设要求，因为它违反的从来不是「变更」，是「一直如此」。
//
// 设计取舍（奥卡姆）：一页规则对应一个面，一个面只做机械可判的那部分。
// 只有「换个人照完整原文读一遍，也必然得出同一结论」的规则才进来；
// 需要意图判断的（dispose 是否真等停稳、回调异常是否被隔离、slot 注册物是否稳定）
// 一律不进，留在 review 车道人工核对——把裁量题伪装成判定题比不判更坏。
//
// 每条规则都带 upstream 出处（文件 + 小节标题），结论可回溯到上游原文位置。

import path from 'node:path'
import { prepareLexicalView, NON_CALL_KEYWORDS } from './scanner.mjs'
import { readPackageJson } from './package-json.mjs'

// 代码区判定用的掩码值，与 scanner 内部一致：0/1/2 之外一律按代码处理
const CODE = 0

/** 可机械判定的常设规则表。 */
export const STANDARDS_RULES = [
  {
    id: 'top-level-await',
    title: '模块顶层使用 await',
    upstream: 'docs/defensive-patterns/package-surface.zh.md#包模块不在模块顶层 await',
    severity: 'MEDIUM',
    priority: 'P1',
    rules: '包模块的异步工作在它调用的函数里启动，模块顶层不使用 `await`、`for await` 或 `await using`：模块顶层的等待会让每个导入方的求值跟着等待，把 rejection 变成模块求值失败，也无法降级成同步 CommonJS 包装。',
    note: '机械判据：缩进为 0 的 `await` 语句。嵌套在函数体、回调、箭头函数里的都不算。',
  },
  {
    id: 'loader-entry-shape',
    title: 'Loader 入口导出面不合规（多出第五个值导出或两种形态混用）',
    upstream: 'docs/defensive-patterns/package-surface.zh.md#插件包导出-loader-所需的东西',
    severity: 'HIGH',
    priority: 'P0',
    rules: '函数插件具名导出 `name`、`inject`、`Config`、`apply`，不加第五个值导出；服务插件默认导出服务类，两种形态不得混用——在四件套旁加默认导出会让 Loader 丢弃整个命名空间。',
    note: '机械判据：入口文件的值导出集合。`export type` 与 `export interface` 是编译期物，不参与判定。',
  },
  {
    id: 'shared-state-no-owner',
    title: '共享状态没有所有者（全局旁路或模块级可变量被重赋值）',
    upstream: 'docs/defensive-patterns/general.zh.md#共享状态只有一个所有者',
    severity: 'HIGH',
    priority: 'P1',
    rules: '共享状态挂在服务或实例上，因此它的所有者是一个有生命周期的具名对象。模块级缓存、单例、全局 `WeakMap`，以及 `Symbol.for` / `globalThis` / `window.__X__` 旁路都会把这个所有者藏起来，并活得比任何一次清理都久。判定条件：说出拥有该值的服务或实例；说不出所有者时，先定所有者再实现。',
    note: '机械判据只有两种（第三轮收窄）：① `globalThis.__X__` / `window.__X__` 赋值；② 模块顶层的 `let`/`var` **被导出**且在函数体里被重新赋值。第二种限定「被导出」，是因为未导出的模块级 `let` 只是本模块的控制流状态，跨实例共享不到——2026-11-05 实测：不限定时本工具自扫命中全是那类状态，逐条核对零可信违规。',
  },
  {
    id: 'cross-package-relative-import',
    title: 'import 跨包伸进别的包的 src（绝对路径或相对路径）',
    upstream: 'docs/defensive-patterns/package-surface.zh.md#包只有两类且两类都是动态插件包',
    severity: 'MEDIUM',
    priority: 'P1',
    rules: '同包测试用相对 `../src/...` 路径触达内部；伸进**别的包**的 src 会绕过 `exports` 映射与包边界检查（测试 fixture 用相对路径引用其他包同样不合格）。绝对路径 import 则让插件绑死本机布局，换台机器就装不上。',
    note: '机械判据：import 说明符以 `/` 开头，或以 `../` 开头且解析后落在插件根之外。',
  },
  {
    id: 'lifecycle-unpaired-resource',
    title: '外部生命周期资源未闭环注销（未在 dispose 中注销监听或清理定时器）',
    upstream: 'docs/defensive-patterns/general.zh.md#资源与生命周期',
    severity: 'HIGH',
    priority: 'P1',
    rules: '申请的未受管外部资源（如原生 `setInterval` / `setTimeout`、`process.on`、`emitter.on`）必须在插件 `dispose` 回调中释放。Cordis 插件在热重载或停用时会销毁 Fork，若未注销将导致孤儿监听器常驻、多次重复触发甚至内存泄漏。',
    note: '机械判据：代码中调用了不受管的 `process.on(...)` / `process.addListener(...)` 或原生 `setInterval(...)`，但在整个模块中未找到配对的 `process.off`/`removeListener` 或 `clearInterval`/`ctx.on(\'dispose\')` 注销逻辑。使用 `ctx.setInterval` 或声明了 dispose 清理逻辑时不计入。',
  },
  {
    id: 'vendor-rescope-unscoped',
    title: '上游 Vendored 依赖未加 @deepseek-ai/ 作用域（裸引用 cordis/schemastery 等）',
    upstream: 'docs/defensive-patterns/package-surface.zh.md#vendored-包改名',
    severity: 'HIGH',
    priority: 'P1',
    rules: '上游已将 cordis、schemastery、cosmokit 及 @cordisjs/plugin-* 统一收归 @deepseek-ai/ 命名空间。插件源码中的 import 说明符、declare module 声明及 package.json 依赖须使用加了作用域的包名（如 @deepseek-ai/cordis），裸名在目标宿主中会导致模块无法解析或多实例冲突。',
    note: '机械判据：源码中出现了 from "cordis" / from "schemastery" / from "cosmokit" / from "@cordisjs/plugin-*" 或 declare module "cordis"，以及 package.json 中依赖键包含上述未 rescoped 的包名。',
  },
  {
    id: 'waterfall-missing-next',
    title: 'Waterfall 事件监听器未调用 next() 透传责任链',
    upstream: 'docs/defensive-patterns/general.zh.md#waterfall-责任链流水线',
    severity: 'HIGH',
    priority: 'P1',
    rules: 'Waterfall 扩展点（如 tools/pre-execute、tools/execute、agent/pre-step、approval/request 等）属于责任链流水线，监听器入参接收 (...args, next)。监听器执行完毕后必须调用 return next() 或 return await next(...) 将控制权交回流水线。若缺少 next() 调用，将静默切断整条管道，导致后续工具或模型流程失效。',
    note: '机械判据：只看 `<ctx>.on("<waterfall 事件>", <函数字面量>)` 这一处，取该监听器函数体的配对花括号区间（不是字符窗口），区间内出现代码区裸 `next(` 或把 `next` 作为函数调用实参委托（如 `helper(options, next)`）均算透传；形参收没收到 `next` 决定报告措辞。函数体写多长都不影响判定——2026-11-06 实测：旧实现的 800 字符窗口把 `next()` 写在监听器第 3300 字符处的合法透传报成断链。`.next(` 与 `?.next(` 是别人身上的同名方法，不算透传（同批实测：dsh-ops 的 `?? next()` 被漏读，而集合迭代的 `it.next()` 会被误读成透传，两个方向都要挡）；仅在注释、字符串、`const x = next` 赋值或嵌套函数形参 `(next) => {}` 里出现也不算透传。第二个实参不是函数字面量（具名引用、调用表达式）不判；箭头函数是表达式体（`=> next()`）不判。',
  },
  {
    id: 'llm-message-missing-source',
    title: '调用 llm.stream 构造的 assistant/tool 消息缺少 DSH MessageSource',
    upstream: 'docs/defensive-patterns/conversation-and-session.zh.md#llm-message-source',
    severity: 'HIGH',
    priority: 'P1',
    rules: 'DSH 内核 `@deepseek-ai/dsh-llm` 的 `LlmRuntime.forAdapter` 与各适配器回放逻辑对 `assistant` 消息直接读取 `message.source.replayState`（不判空），`tool` 消息同样要求 `source` 与 `toolCallId`。插件直接构造发往 `llm.stream()` 的 `assistant` 消息时必须携带 `source: { kind: "model", provider, model }`（或使用 `createAssistantMessage`），否则首次多轮追问必抛 `TypeError: Cannot read properties of undefined (reading \'replayState\')`。',
    note: '机械判据：仅在加载模块图内存在 `llm.stream(` 调用的插件上生效。扫描代码区中同时带顶层 `content:` 与 `role:`（值含 `\'assistant\'` 或 `\'tool\'`）的对象字面量，排除已有 `source:`、含对象展开 `...`、或同包已在 `llm.stream` 入口按 `role === \'assistant\'` 统一补齐 `source: { kind: \'model\' }` 规范化的情况。纯 UI 气泡 `{ role: \'assistant\', text: \'\' }` 与非 LLM 插件不触发。',
  },
  {
    id: 'llm-stream-chunk-field',
    title: '消费 llm.stream 的 text-delta/reasoning-delta 错读 .delta 而非 .text',
    upstream: 'docs/defensive-patterns/conversation-and-session.zh.md#llm-stream-chunk',
    severity: 'HIGH',
    priority: 'P1',
    rules: 'DSH `@deepseek-ai/dsh-llm` 的 `StreamChunk` 对 `text-delta` 与 `reasoning-delta` 定义的文本字段名是 `chunk.text`（而非 OpenAI/Vercel AI SDK 惯用的 `chunk.delta`）。错读 `chunk.delta` 不会抛错，但会静默拼接出空字符串。',
    note: '机械判据：仅在包含 `llm.stream(` 调用的模块内生效。定位代码区 `<v>.type === \'text-delta\'` 或 `\'reasoning-delta\'` 所在的条件语句/行，若紧随读取 `<v>.delta` 且未读取 `<v>.text`，即判定命中。前端自定义 SSE 事件的 `payload.delta` 不在 `llm.stream` 模块内，不触发。',
  },
]

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function collectExportTargets(node, out) {
  if (!node) return
  if (typeof node === 'string') {
    out.add(normalizeRelPath(node))
    return
  }
  if (typeof node === 'object') {
    for (const val of Object.values(node)) {
      collectExportTargets(val, out)
    }
  }
}

/**
 * 从 package.json 提取 bin 脚本路径与插件对外入口路径，用于区分独立 CLI 子进程脚本与 Cordis 宿主插件模块。
 * @param {object|null|undefined} pkg package.json 对象
 * @returns {{ binFiles: Set<string>, entryFiles: Set<string> }}
 */
export function collectPackageScriptRoles(pkg) {
  const binFiles = new Set()
  const entryFiles = new Set()
  if (!pkg || typeof pkg !== 'object') return { binFiles, entryFiles }

  if (typeof pkg.bin === 'string') {
    binFiles.add(normalizeRelPath(pkg.bin))
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const val of Object.values(pkg.bin)) {
      if (typeof val === 'string' && val.trim()) binFiles.add(normalizeRelPath(val))
    }
  }

  if (typeof pkg.main === 'string' && pkg.main.trim()) {
    entryFiles.add(normalizeRelPath(pkg.main))
  }
  if (typeof pkg.exports === 'string') {
    entryFiles.add(normalizeRelPath(pkg.exports))
  } else if (pkg.exports && typeof pkg.exports === 'object') {
    collectExportTargets(pkg.exports['.'], entryFiles)
    collectExportTargets(pkg.exports['./client'], entryFiles)
  }

  return { binFiles, entryFiles }
}

/**
 * 判定源码是否属于独立 Node CLI / bin 脚本（在独立短生命周期子进程中运行，不适用 Cordis 热重载生命周期规则）。
 * 插件自身的 main / exports 入口即使同时挂在 bin 上，仍受 Cordis 生命周期约束。
 * @param {string} relFile 相对插件根目录的文件路径
 * @param {string} source 文件原文
 * @param {{ binFiles: Set<string>, entryFiles: Set<string> }} roles 角色表
 * @returns {boolean}
 */
export function isStandaloneCliFile(relFile, source, roles) {
  const norm = normalizeRelPath(relFile)
  if (roles.entryFiles.has(norm)) return false
  return roles.binFiles.has(norm) || /^#!.*\bnode\b/.test(source || '')
}

/** 函数插件的四件套导出名。 */
export const FUNC_PLUGIN_EXPORTS = ['name', 'inject', 'Config', 'apply']

/** 按 id 取规则原文。id 写错直接抛，别让拼错的规则名静默退化成空串/报错位置不明。 */
function ruleText(id) {
  const meta = STANDARDS_RULES.find((r) => r.id === id)
  if (!meta) throw new Error(`未知常设规则 id: ${id}`)
  return meta.rules
}

/** 需要剥离的注释与字符串都由词法视图负责，这里只从干净代码区里取行。 */
function codeLines(code) {
  return code.split('\n')
}

/**
 * 该下标是否落在代码区（注释与字符串里不算）。
 * @param {Uint8Array} mask 字符掩码
 * @param {number} index 字符下标
 * @returns {boolean} 是否代码区
 */
function inCode(mask, index) {
  return mask[index] === CODE
}

/**
 * 收集入口文件的值导出名。
 *
 * 形式覆盖 `export const/let/var/function/class/async function` 与 `export { a, b as c }`。
 * 类型导出（`export type` / `export interface`）与 `export default` 单独归类：
 * 前者不参与判定，后者的合规性取决于是否与具名导出混用。
 * @param {string} code 代码区文本
 * @param {Uint8Array} mask 字符掩码
 * @param {(i: number) => number} lineOf 行号查询
 * @returns {{ values: Array<{name: string, line: number}>, hasDefault: boolean, typeOnly: string[] }} 导出面
 */
export function collectEntryExports(code, mask, lineOf) {
  const values = []
  const typeOnly = []
  let hasDefault = false

  // export default
  const defaultRe = /^[ \t]*export\s+default\b/gm
  let m
  while ((m = defaultRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) hasDefault = true
  }

  // export type / export interface：编译期物，不参与判定
  const typeRe = /\bexport\s+(?:type|interface)\s+([A-Za-z_$][\w$]*)/g
  while ((m = typeRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) typeOnly.push(m[1])
  }

  // export <decl>
  const declRe = /\bexport\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g
  while ((m = declRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) values.push({ name: m[1], line: lineOf(m.index) })
  }

  // export { a, b as c } 与 export { type a, type b as c }
  const listRe = /\bexport\s*(?:type\s*)?\{([^}]*)\}/g
  while ((m = listRe.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const isExportType = /\bexport\s+type\s*\{/.test(m[0])
    for (const raw of m[1].split(',')) {
      const part = raw.trim()
      if (!part) continue
      if (isExportType || part.startsWith('type ')) {
        const typeName = part.replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim()
        if (typeName) typeOnly.push(typeName)
        continue
      }
      const name = (part.split(/\s+as\s+/).pop() || part).trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) values.push({ name, line: lineOf(m.index) })
    }
  }

  return { values, hasDefault, typeOnly }
}

/**
 * 对一个插件目录跑常设规则检测。
 * @param {string} pluginDir 插件根
 * @param {{ files?: Array<{ file: string, source: string }> }} [options] 显式给文件（自检用；默认由调用方传 files）
 * @returns {{ findings: Array<object>, scannedFiles: number, entry: string|null, exportNames: string[] }} 检测结果
 */
export function scanStandards(pluginDir, { files = null, entryFile = null, pkg = null } = {}) {
  const findings = []
  const scanned = files || []
  const resolvedPkg = pkg || (pluginDir ? readPackageJson(pluginDir) : null)
  const scriptRoles = collectPackageScriptRoles(resolvedPkg)
  const push = (rule, file, line, extra = {}) => {
    const meta = STANDARDS_RULES.find((r) => r.id === rule)
    findings.push({
      rule,
      dimension: 'standards',
      severity: meta.severity,
      priority: meta.priority,
      file,
      line,
      title: meta.title,
      detail: meta.rules,
      upstream: meta.upstream,
      ...extra,
    })
  }

  // 入口文件先定：只有它是 Loader 读的那个面，导出面规则只对它生效
  let entryRel = entryFile
  if (!entryRel) {
    for (const cand of ['lib/index.js', 'lib/index.mjs', 'src/index.ts', 'src/index.tsx', 'index.js']) {
      if (scanned.some((f) => f.file === cand)) { entryRel = cand; break }
    }
    if (!entryRel) {
      const hit = scanned.find((f) => /(?:^|\/)(?:lib|src|dist)?\/?index\.(?:js|mjs|cjs|ts|tsx)$/.test(f.file))
      if (hit) entryRel = hit.file
    }
  }

  let exportNames = []
  const preparedFiles = scanned.map((fileEntry) => ({
    ...fileEntry,
    _lex: fileEntry.lexical || prepareLexicalView(fileEntry.source),
  }))

  // 包级信号：只有真正调用 DSH llm.stream 的插件才检查 LLM 消息与流式块契约，避免日志/UI 插件误报
  const pkgCallsLlmStream = preparedFiles.some(({ _lex }) => hasLlmStreamCall(_lex.code, _lex.mask))
  const pkgNormalizesAssistantSource = pkgCallsLlmStream && preparedFiles.some(({ _lex }) => hasRoleSourceNormalizer(_lex.code, _lex.mask, 'assistant', 'model'))
  const pkgNormalizesToolSource = pkgCallsLlmStream && preparedFiles.some(({ _lex }) => hasRoleSourceNormalizer(_lex.code, _lex.mask, 'tool', 'tool'))

  for (const fileEntry of preparedFiles) {
    const { file, source } = fileEntry
    const { code, mask, lineOf } = fileEntry._lex
    const lines = codeLines(code)
    const standaloneCli = Boolean(fileEntry.standaloneCli) || isStandaloneCliFile(file, source, scriptRoles)

    // 规则 1：模块顶层 await（缩进为 0）
    for (let i = 0; i < lines.length; i += 1) {
      if (/^(?:await\s|for\s+await\s|await\s+using\s)/.test(lines[i])) {
        push('top-level-await', file, i + 1)
      }
    }

    // 规则 3：共享状态没有所有者。只认两种机械可判形态——
    // 泛化的「模块级容器」判不出来：常量查表容器（`const X = new Set([...])` 只读）
    // 与真正的共享可变容器在文本上长得一样，先能后对的代价是把常量表全报成违规。
    // 2026-11-05 实测：泛化版在 dsh-llm-fallbacks 上 10 命中、dsh-image-gen 上 35 命中，
    // 逐条核对全是常量表与编译后产物，故收窄。
    for (const hit of findSharedStateWithoutOwner(lines, mask)) {
      push('shared-state-no-owner', file, hit.line, { evidence: hit.evidence, detail: `${ruleText('shared-state-no-owner')} ${hit.why}` })
    }

    // 规则 4：跨包相对 import / 绝对路径 import
    // 2026-11-25 实测（@taxueseek/argo-dsh）：浏览器客户端文件通过插件自注册的 HTTP 静态路由加载
    // 同源 ESM 模块（如 import('/argo/workbench-client.js')、import ... from '/argo/workbench-md.js'）
    // 是合法的浏览器根相对 URL，并非绑死本机目录的绝对文件系统路径；
    // 只有命中已知本机文件系统根前缀、含源码/包树段（/src/、/packages/、/node_modules/），
    // 或出现在非客户端文件里的 '/' 开头 import 才判定为绝对路径违规。
    const isClientFile = /(?:^|\/)(?:client|web|ui)(?:\/|[-_.])|[-_.]client\.(?:m?js|cjs|tsx?)$/i.test(file)
    const isOsAbsPath = (src) =>
      /^\/(?:Users|home|root|tmp|var|private|opt|etc|usr|Volumes|mnt|data|srv|proc|sys|Applications|Library|System|abs|workspace|workspaces)\//.test(src) ||
      /(?:^|\/)(?:src|packages|node_modules)\//.test(src)
    const isBrowserStaticRoute = (src) =>
      isClientFile && !isOsAbsPath(src) && /^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(src)

    for (const imp of collectImportSources(code, mask, lineOf)) {
      if (imp.source.startsWith('/')) {
        if (!isBrowserStaticRoute(imp.source)) {
          push('cross-package-relative-import', file, imp.line, { evidence: imp.source })
        }
        continue
      }
      if (!imp.source.startsWith('..')) continue
      const resolved = path.resolve(pluginDir, path.dirname(file), imp.source)
      const rel = path.relative(pluginDir, resolved)
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        push('cross-package-relative-import', file, imp.line, { evidence: imp.source })
      }
    }

    // 规则 5：外部生命周期资源未闭环注销（独立 Node CLI / bin 脚本运行在自有子进程，跳过热重载清理检查）
    if (!standaloneCli) {
      for (const hit of findUnpairedLifecycleResources(code, mask, lineOf)) {
        push('lifecycle-unpaired-resource', file, hit.line, {
          evidence: hit.evidence,
          detail: `${ruleText('lifecycle-unpaired-resource')} ${hit.why}`,
        })
      }
    }

    // 规则 6：上游 Vendored 依赖未加 @deepseek-ai/ 作用域
    for (const hit of findUnscopedVendorImports(code, mask, lineOf)) {
      push('vendor-rescope-unscoped', file, hit.line, {
        evidence: hit.evidence,
        detail: `${ruleText('vendor-rescope-unscoped')} 命中未 rescoped 的裸包名 \`${hit.pkg}\`，建议迁移至 \`${hit.target}\`。`,
      })
    }

    // 规则 7：Waterfall 事件未调用 next() 透传
    for (const hit of findBrokenWaterfallListeners(code, mask, lineOf)) {
      push('waterfall-missing-next', file, hit.line, {
        evidence: hit.evidence,
        detail: `${ruleText('waterfall-missing-next')} 监听了 Waterfall 扩展点 \`${hit.event}\`。${hit.why}`,
      })
    }

    // 规则 8：DSH llm.stream 构造的 assistant/tool 消息缺失 source（或 toolCallId）
    if (pkgCallsLlmStream) {
      for (const hit of findLlmMessagesMissingSource(code, mask, lineOf, {
        hasAssistantNormalizer: pkgNormalizesAssistantSource,
        hasToolNormalizer: pkgNormalizesToolSource,
      })) {
        push('llm-message-missing-source', file, hit.line, {
          evidence: hit.evidence,
          detail: `${ruleText('llm-message-missing-source')} ${hit.why}`,
        })
      }
    }

    // 规则 9：消费 llm.stream 的 text-delta/reasoning-delta 错读 .delta 而非 .text
    if (hasLlmStreamCall(code, mask)) {
      for (const hit of findWrongLlmStreamChunkFields(code, mask, lineOf)) {
        push('llm-stream-chunk-field', file, hit.line, {
          evidence: hit.evidence,
          detail: `${ruleText('llm-stream-chunk-field')} ${hit.why}`,
        })
      }
    }

    // 规则 2：Loader 入口导出面（只判入口）
    if (entryRel && file === entryRel) {
      const collected = collectEntryExports(code, mask, lineOf)
      exportNames = collected.values.map((v) => v.name)
      const hasFunc = FUNC_PLUGIN_EXPORTS.every((n) => exportNames.includes(n))
      if (hasFunc) {
        const extra = collected.values.filter((v) => !FUNC_PLUGIN_EXPORTS.includes(v.name))
        if (collected.hasDefault) {
          push('loader-entry-shape', file, 1, {
            evidence: 'export default',
            severity: 'HIGH',
            priority: 'P0',
            detail: `${ruleText('loader-entry-shape')} 本次在入口里同时看到具名导出与 \`export default\`，Loader 会按服务插件处理并丢掉具名那半边。`,
          })
        }
        for (const v of extra) {
          // 上游 package-surface.zh.md 明确允许导出供外部 extends/throw 的 Service 类、Error 类及 Adapter 类
          if (/(?:Service|Error|Exception|Adapter)$/.test(v.name)) continue
          push('loader-entry-shape', file, v.line, {
            evidence: `export ${v.name}`,
            severity: 'LOW',
            priority: 'P2',
            detail: `${ruleText('loader-entry-shape')} 本次多出的值导出是 \`${v.name}\`。若它只是同包测试或辅助逻辑，建议通过子路径导出或内部引用，保持最小包面。`,
          })
        }
      }
    }
  }

  return { findings, scannedFiles: scanned.length, entry: entryRel, exportNames }
}

/**
 * 找「共享状态没有所有者」的两种机械可判形态。
 *
 * 形态甲：`globalThis.__X__ = ...` / `window.__X__ = ...`（全局旁路，原文反面样例就是这个）。
 * 形态乙：模块顶层的 `let`/`var` 具名声明，在函数体里被重新赋值——跨实例共享的可变状态，
 *        而原文明确要求它挂在服务或实例的字段上。
 * 模块顶层 `const` 一律不看（常量表与只读查表容器是合法写法）。
 * @param {string[]} lines 代码区按行切分
 * @param {Uint8Array} mask 字符掩码
 * @returns {Array<{ line: number, evidence: string, why: string }>} 命中
 */
function findSharedStateWithoutOwner(lines, mask) {
  const hits = []
  // 单个或双下划线前缀都算（原文反面样例是 `globalThis.__dshCache`，只有一个前导下划线）
  const sideChannel = /\b(?:globalThis|window)\s*\.\s*_[A-Za-z_$][\w$]*\s*=/
  const topLevelMutable = /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\b/

  // 只收「被导出」的模块级可变量：未导出的那种是本模块控制流状态，跨实例共享不到
  const exportedNames = new Set()
  const code = lines.join('\n')
  let em
  const exportDeclRe = /\bexport\s+(?:let|var)\s+([A-Za-z_$][\w$]*)/g
  while ((em = exportDeclRe.exec(code)) !== null) exportedNames.add(em[1])
  const exportListRe = /\bexport\s*\{([^}]*)\}/g
  while ((em = exportListRe.exec(code)) !== null) {
    for (const raw of em[1].split(',')) {
      const name = (raw.trim().split(/\s+as\s+/).pop() || '').trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) exportedNames.add(name)
    }
  }

  const mutableNames = new Map()
  for (let i = 0; i < lines.length; i += 1) {
    const m = topLevelMutable.exec(lines[i])
    if (m && exportedNames.has(m[1])) mutableNames.set(m[1], i + 1)
  }

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (sideChannel.test(line)) {
      hits.push({ line: i + 1, evidence: line.trim(), why: '这是原文列出的全局旁路写法，所有者被藏进全局命名空间。' })
    }
    // 缩进不为 0 ⇒ 这一行在函数体或块里，对模块级可变量的赋值就是跨实例共享
    if (/^[ \t]/.test(line)) {
      for (const [name, declLine] of mutableNames) {
        if (new RegExp(`(?:^|[^.\\w$])${name}\\s*(?:=(?!=)|\\+=|-=|\\+\\+|--)`).test(line)) {
          hits.push({
            line: i + 1,
            evidence: line.trim(),
            why: `\`${name}\` 在第 ${declLine} 行声明为模块级可变，这里在函数体里写它——多个实例会共享同一份状态。改挂在服务或实例的字段上。`,
          })
        }
      }
    }
  }
  return hits
}

/** 取某一行的首个字符下标（用于把「整行命中」映射回掩码位置）。 */
function maskIndexOfLine(code, lineIndex) {
  let idx = 0
  for (let i = 0; i < lineIndex; i += 1) {
    const nl = code.indexOf('\n', idx)
    if (nl === -1) return Math.max(0, code.length - 1)
    idx = nl + 1
  }
  return idx
}

/** 收 import 说明符（含 `import type`，类型引用同样是边界信号）与动态 import。 */
function collectImportSources(code, mask, lineOf) {
  const out = []
  const re = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g
  let m
  while ((m = re.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const src = m[1] || m[2]
    if (src) out.push({ source: src, line: lineOf(m.index) })
  }
  return out
}

/**
 * 常设规则保持度打分（100 起扣，只扣不判）。
 * @param {Array<object>} findings scanStandards 的命中
 * @returns {number} 0-100
 */
export function standardsScore(findings) {
  let score = 100
  for (const f of findings) {
    if (f.severity === 'HIGH') score -= 15
    else if (f.severity === 'MEDIUM') score -= 8
    else score -= 4
  }
  return Math.max(0, score)
}

/**
 * 找外部生命周期资源未成对注销的违规。
 *
 * 机械判据：
 * 1. 原生 `process.on(...)` / `process.addListener(...)`：代码区调用，但模块内无 `process.off` / `removeListener` 且无 `dispose`。
 * 2. 原生 `setInterval(...)`：代码区调用（非 `ctx.setInterval` 等方法），但模块内无 `clearInterval` 且无 `dispose`。
 * 字符串与注释里的同名调用由词法掩码 mask 自动过滤。
 * @param {string} code 文本
 * @param {Uint8Array} mask 掩码
 * @param {(idx: number) => number} lineOf 行号定位
 * @returns {Array<{ line: number, evidence: string, why: string }>}
 */
export function findUnpairedLifecycleResources(code, mask, lineOf) {
  const hits = []

  let hasDispose = false
  let hasProcessOff = false
  let hasClearInterval = false

  const disposeRe = /\bdispose\b/g
  let m
  while ((m = disposeRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) { hasDispose = true; break }
  }

  const offRe = /\bprocess\s*\.\s*(?:off|removeListener)\b/g
  while ((m = offRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) { hasProcessOff = true; break }
  }

  const clearRe = /\bclearInterval\b/g
  while ((m = clearRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) { hasClearInterval = true; break }
  }

  // 1. process.on / process.addListener
  if (!hasDispose && !hasProcessOff) {
    const procOnRe = /\bprocess\s*\.\s*(?:on|addListener)\s*\(/g
    while ((m = procOnRe.exec(code)) !== null) {
      if (inCode(mask, m.index)) {
        const line = lineOf(m.index)
        const lineText = code.split('\n')[line - 1]?.trim() || 'process.on(...)'
        hits.push({
          line,
          evidence: lineText,
          why: '调用了全局 `process.on` / `process.addListener`，但未发现 `process.off`、`removeListener` 或 `dispose` 注销调用。热重载时会导致监听器重复常驻与内存泄漏。',
        })
      }
    }
  }

  // 2. 原生 setInterval(...)，排除 obj.setInterval (如 ctx.setInterval)
  if (!hasDispose && !hasClearInterval) {
    const timerRe = /(?:^|[^.\w$])setInterval\s*\(/g
    while ((m = timerRe.exec(code)) !== null) {
      const matchStr = m[0]
      const offset = matchStr.indexOf('setInterval')
      const actualIdx = m.index + offset
      if (inCode(mask, actualIdx)) {
        const line = lineOf(actualIdx)
        const lineText = code.split('\n')[line - 1]?.trim() || 'setInterval(...)'
        hits.push({
          line,
          evidence: lineText,
          why: '调用了原生不受管的 `setInterval`，但未发现 `clearInterval` 或 `dispose` 清理逻辑。改用 `ctx.setInterval` 或在 `ctx.on(\'dispose\')` 中清理。',
        })
      }
    }
  }

  return hits
}

export const VENDOR_UNSCOPED_PACKAGES = [
  'cordis',
  'cosmokit',
  'schemastery',
  '@cordisjs/plugin-loader',
  '@cordisjs/plugin-include',
  '@cordisjs/plugin-group',
  '@cordisjs/plugin-timer',
  '@cordisjs/plugin-hmr',
  '@cordisjs/plugin-logger-console',
]

export const WATERFALL_EVENTS = new Set([
  'agent/pre-step',
  'agent/request-error',
  'approval/request',
  'compaction/summary-error',
  'connection/request',
  'fs/delete-intent',
  'fs/edit-intent',
  'fs/write-intent',
  'llm/stream',
  'system-prompt/assemble',
  'tools/execute',
  'tools/pre-execute',
  'tools/post-execute',
])

/**
 * 找未加 @deepseek-ai/ 前缀的裸 vendor 引用。
 * @param {string} code 文本
 * @param {Uint8Array} mask 掩码
 * @param {(idx: number) => number} lineOf 行号定位
 * @returns {Array<{ line: number, evidence: string, pkg: string, target: string }>}
 */
export function findUnscopedVendorImports(code, mask, lineOf) {
  const hits = []
  const importRe = /\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]|\bdeclare\s+module\s+['"]([^'"]+)['"]/g
  let m
  while ((m = importRe.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const pkg = m[1] || m[2] || m[3]
    if (VENDOR_UNSCOPED_PACKAGES.includes(pkg)) {
      const line = lineOf(m.index)
      hits.push({
        line,
        evidence: m[0],
        pkg,
        target: `@deepseek-ai/${pkg.replace('@cordisjs/plugin-', 'cordis-plugin-')}`,
      })
    }
  }
  return hits
}

/**
 * 未扫描到的下标一律按代码区处理（掩码只覆盖已扫描的前缀）。
 * @param {Uint8Array} mask 掩码
 * @param {number} i 下标
 * @returns {boolean} 是否代码区
 */
function codeAt(mask, i) {
  return mask[i] === undefined || mask[i] === CODE
}

/**
 * 从 `{` 出发取配对的 `}` 下标，字符串与注释里的花括号不参与计数。
 *
 * 花括号必须成对，未配对时返回 `null`——调用方据此放弃本处判定，
 * 宁可不报，也不用窗口长度冒充作用域（那是假阳性的来源）。
 * @param {string} code 代码区文本
 * @param {Uint8Array} mask 掩码
 * @param {number} openIdx `{` 的下标
 * @returns {number|null} 配对 `}` 的下标
 */
function matchingBrace(code, mask, openIdx) {
  let depth = 0
  for (let i = openIdx; i < code.length; i += 1) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return null
}

/**
 * 取参数列表 `(` 的配对 `)` 下标，字符串与注释里的圆括号不参与计数。
 * @param {string} code 代码区文本
 * @param {Uint8Array} mask 掩码
 * @param {number} openIdx `(` 的下标
 * @returns {number|null} 配对 `)` 的下标
 */
function matchingParen(code, mask, openIdx) {
  let depth = 0
  for (let i = openIdx; i < code.length; i += 1) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return null
}

/**
 * 从形参起点取到函数体的 `{` 下标；表达式体（`=> foo()`）与对象字面量体（`=> ({...})`）返回 `null`。
 *
 * `function` 形态的 `{` 必然是函数体，见到就返回。箭头形态要区分块体与表达式体：
 * 箭头表达式体里的对象字面量 `{` 也落在深度 0，靠「它跟着谁」反推——区间后紧跟
 * `)` 或 `,` 说明这个 `{` 是 `on(...)` 实参列表里的对象字面量，不是函数体。
 * 2026-11-06 实测：不区分时，`(exec, next) => refusal({...}) ?? next()` 会把对象
 * 字面量当函数体，函数体外的 `next()` 就看不见了（dsh-ops 假阳性）。
 * @param {string} code 代码区文本
 * @param {Uint8Array} mask 掩码
 * @param {number} from 起始扫描下标
 * @param {boolean} isArrow 是否箭头形态
 * @returns {number|null} 函数体 `{` 的下标
 */
function bodyOpenBrace(code, mask, from, isArrow = false) {
  let depth = 0
  for (let i = from; i < code.length; i += 1) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '(' || ch === '[') {
      depth += 1
    } else if (ch === '{') {
      if (depth === 0) {
        if (!isArrow) return i
        // 箭头形态从 `=>` 之后起扫，所以这里的 depth 0 是「还没越过 `on(` 的 `)`」：
        // 对象字面量 `{` 与函数体 `{` 都在这一层。往前看同一逻辑行的开头——
        // 形如 `... => {` 才是块体，`... => ({` / `... => refusal({` 是表达式体。
        // 2026-11-06 实测：早前用「配对 `}` 后面跟什么」判会看穿到 `on(` 的外层 `)`，
        // 把合法块体误判成对象字面量（`(tool, args) => { … }` 这种最常见写法直接漏报）。
        const lineStart = code.lastIndexOf('\n', i) + 1
        return /=>\s*$/.test(code.slice(lineStart, i)) ? i : null
      }
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
    } else if (ch === ';' && depth <= 0) {
      // 深度 0 的分号：箭头函数是表达式体（`=> foo();`），或形参已经结束
      return null
    }
  }
  return null
}

function hasDirectNextCall(bodySlice, bodyOffset, mask) {
  for (const hit of bodySlice.matchAll(/\bnext\s*\(/g)) {
    const absIdx = bodyOffset + hit.index
    if (!codeAt(mask, absIdx)) continue
    const before = hit.index > 0 ? bodySlice[hit.index - 1] : ''
    if (before !== '.') return true
  }
  return false
}

// 「关键字加括号不是调用」的词表在 scanner.mjs（NON_CALL_KEYWORDS）——
// 词法知识只留一份，这里不再自带一份会各自漂移的副本。
function findEnclosingOpenParen(code, mask, baseOffset, localPos) {
  let parenDepth = 0
  let bracketDepth = 0
  let braceDepth = 0
  for (let i = localPos - 1; i >= 0; i -= 1) {
    if (!codeAt(mask, baseOffset + i)) continue
    const ch = code[i]
    if (ch === ')') parenDepth += 1
    else if (ch === ']') bracketDepth += 1
    else if (ch === '}') braceDepth += 1
    else if (ch === '(') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return i
      if (parenDepth > 0) parenDepth -= 1
    } else if (ch === '[') {
      if (bracketDepth > 0) bracketDepth -= 1
    } else if (ch === '{') {
      if (braceDepth > 0) braceDepth -= 1
    }
  }
  return null
}

function hasDelegatedNextArgument(bodySlice, bodyOffset, mask) {
  for (const hit of bodySlice.matchAll(/\bnext\b/g)) {
    const absIdx = bodyOffset + hit.index
    if (!codeAt(mask, absIdx)) continue
    const prevNonWs = bodySlice.slice(0, hit.index).match(/(\S)\s*$/)?.[1] || ''
    const nextNonWs = bodySlice.slice(hit.index + 4).match(/^\s*(\S)/)?.[1] || ''
    if ((prevNonWs !== '(' && prevNonWs !== ',') || (nextNonWs !== ',' && nextNonWs !== ')')) continue

    const openParen = findEnclosingOpenParen(bodySlice, mask, bodyOffset, hit.index)
    if (openParen === null) continue
    const beforeParen = bodySlice.slice(0, openParen).replace(/\s+$/, '')
    if (!beforeParen || !/[\w$\])]$/.test(beforeParen)) continue
    const trailingWord = beforeParen.match(/([A-Za-z_$][\w$]*)$/)?.[1]
    if (trailingWord && NON_CALL_KEYWORDS.has(trailingWord)) continue

    const closeParen = matchingParen(bodySlice, mask.subarray(bodyOffset, bodyOffset + bodySlice.length), openParen)
    if (closeParen === null) continue
    const afterParen = bodySlice.slice(closeParen + 1).trimStart()
    if (afterParen.startsWith('=>') || afterParen.startsWith('{')) continue
    return true
  }
  return false
}

/**
 * 找监听了 Waterfall 扩展点但未调用或委托 next() 的断链隐患。
 *
 * 作用域按函数体边界取，不按字符窗口：`next()` 或实参委托（如 `helper(options, next)`）
 * 出现在监听器自己的函数体代码区里才算透传，写在第 3300 个字符处同样算数（旧实现只看监听器后 800 字符，
 * 实测把合法透传报成断链）。
 * 第二个实参不是函数字面量时不判：具名引用（`ctx.on('x', handler)`）连匹配都进不来，
 * 调用表达式（`ctx.on('x', makeHandler())`）由箭头分支的 `=>` 前瞻挡掉。
 * @param {string} code 文本
 * @param {Uint8Array} mask 掩码
 * @param {(idx: number) => number} lineOf 行号定位
 * @returns {Array<{ line: number, event: string, evidence: string, why: string }>}
 */
export function findBrokenWaterfallListeners(code, mask, lineOf) {
  const hits = []
  const onRe = /\bon\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?:async\s+)?(?:(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>|function\s*([A-Za-z_$][\w$]*)?\s*\()/g
  let m
  while ((m = onRe.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const eventName = m[1]
    if (!WATERFALL_EVENTS.has(eventName)) continue

    const line = lineOf(m.index)
    const evidence = code.split('\n')[line - 1]?.trim() || `ctx.on('${eventName}', ...)`

    // 形态由捕获组指认：m[2]/m[3] 有值就是箭头形态（形参已在组里），
    // 否则是 function 形态（形参还没配平，`(` 落在 m[0] 末尾）。
    // `=>` 与 `function` 都在各自的备选分支里且是匹配前提，所以
    // `ctx.on('x', makeHandler())` 这类调用表达式根本进不来。
    const isArrowForm = m[2] !== undefined || m[3] !== undefined
    let params
    let bodyStart
    if (isArrowForm) {
      params = m[2] ?? m[3]
      // 从 `=>` 之后起扫：那个位置 paren 深度为 0，函数体的 `{` 落在自己这一层，
      // 表达式体则会在 `on(` 的 `)` 上以 depth<0 收场
      bodyStart = bodyOpenBrace(code, mask, m.index + m[0].lastIndexOf('=>') + 2, true)
    } else {
      const openParen = m.index + m[0].length - 1
      const closeParen = matchingParen(code, mask, openParen)
      if (closeParen === null) continue
      params = code.slice(openParen + 1, closeParen)
      bodyStart = bodyOpenBrace(code, mask, closeParen + 1)
    }
    // 只有块体才判：箭头函数的表达式体（`=> next()`）必然调了 next
    if (bodyStart === null) continue

    const bodyEnd = matchingBrace(code, mask, bodyStart)
    if (bodyEnd === null) continue

    const hasNextParam = /(?:^|[,(\s])next\s*(?:[,)=:\s]|$)/.test(params)
    const bodyOffset = bodyStart + 1
    const bodySlice = code.slice(bodyOffset, bodyEnd)
    // 只看代码区里的裸 `next(` 或实参委托（如 `iot.stream(options, next)`）：
    // `.next(` 与 `?.next(` 是别人身上的同名方法，不算透传；注释/字符串/赋值/嵌套形参不算透传。
    if (hasDirectNextCall(bodySlice, bodyOffset, mask)) continue
    if (hasNextParam && hasDelegatedNextArgument(bodySlice, bodyOffset, mask)) continue

    const why = hasNextParam
      ? '监听器形参收了 `next`，但函数体内没有调用或委托 `next`——流水线会在这一步静默停住，后续监听器与宿主默认行为都不再执行。'
      : '监听器的形参里没有 `next`——waterfall 扩展点的监听器必须接收并调用 `next()`，否则责任链在这里断开。'
    hits.push({ line, event: eventName, evidence, why })
  }
  return hits
}

function hasLlmStreamCall(code, mask) {
  const re = /(?:\bllm\s*(?:\?\.)?\.\s*stream\s*\(|\.\s*get\s*\(\s*['"]llm['"]\s*\)\s*(?:\?\.)?\.\s*stream\s*\()/g
  let m
  while ((m = re.exec(code)) !== null) {
    if (inCode(mask, m.index)) return true
  }
  return false
}

function hasRoleSourceNormalizer(code, mask, role, sourceKind) {
  const roleRe = new RegExp(`\\.role\\s*===\\s*['"]${role}['"]`, 'g')
  const sourceRe = new RegExp(`\\bsource\\s*:\\s*\\{[^{}]*\\bkind\\s*:\\s*['"]${sourceKind}['"]`, 'g')
  let hasRole = false
  let m
  while ((m = roleRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) { hasRole = true; break }
  }
  if (!hasRole) return false
  while ((m = sourceRe.exec(code)) !== null) {
    if (inCode(mask, m.index)) return true
  }
  return false
}

function findEnclosingOpenBrace(code, mask, pos) {
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  for (let i = pos - 1; i >= 0; i -= 1) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '}') braceDepth += 1
    else if (ch === ')') parenDepth += 1
    else if (ch === ']') bracketDepth += 1
    else if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return i
      if (braceDepth > 0) braceDepth -= 1
    } else if (ch === '(') {
      if (parenDepth > 0) parenDepth -= 1
    } else if (ch === '[') {
      if (bracketDepth > 0) bracketDepth -= 1
    }
  }
  return null
}

/**
 * 解析对象字面量 `{ ... }` 顶层属性键（忽略嵌套对象/数组/括号内键）与对象展开标记。
 * @param {string} code 源码
 * @param {Uint8Array} mask 掩码
 * @param {number} openBrace `{` 下标
 * @param {number} closeBrace `}` 下标
 * @returns {{ keys: Map<string, string>, hasSpread: boolean }}
 */
function inspectTopLevelObjectProps(code, mask, openBrace, closeBrace) {
  const keys = new Map()
  let hasSpread = false
  let braceDepth = 0
  let parenDepth = 0
  let bracketDepth = 0
  let segStart = openBrace + 1

  const flushSegment = (segEnd) => {
    // 跳过段首空白
    let s = segStart
    while (s < segEnd && /\s/.test(code[s])) s += 1
    if (s >= segEnd) return
    if (codeAt(mask, s) && code.slice(s, s + 3) === '...') {
      hasSpread = true
      return
    }
    const seg = code.slice(s, segEnd)
    const m = seg.match(/^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/)
    if (m && codeAt(mask, s)) {
      keys.set(m[1], m[2].trim())
    }
  }

  for (let i = openBrace + 1; i < closeBrace; i += 1) {
    if (!codeAt(mask, i)) continue
    const ch = code[i]
    if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    else if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (ch === ',' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      flushSegment(i)
      segStart = i + 1
    }
  }
  flushSegment(closeBrace)
  return { keys, hasSpread }
}

/**
 * 找发往 DSH llm.stream 的 assistant/tool 消息对象字面量缺失 `source`（或 `toolCallId`）的契约违规。
 * @param {string} code 文本
 * @param {Uint8Array} mask 掩码
 * @param {(idx: number) => number} lineOf 行号定位
 * @param {{ hasAssistantNormalizer?: boolean, hasToolNormalizer?: boolean }} [opts] 包级规范化豁免
 * @returns {Array<{ line: number, evidence: string, why: string }>}
 */
export function findLlmMessagesMissingSource(code, mask, lineOf, opts = {}) {
  const hits = []
  const seenObjects = new Set()
  const roleRe = /(?:^|[{,\s])role\s*:/g
  let m
  while ((m = roleRe.exec(code)) !== null) {
    const keyIdx = m.index + m[0].indexOf('role')
    if (!inCode(mask, keyIdx)) continue
    const openBrace = findEnclosingOpenBrace(code, mask, keyIdx)
    if (openBrace === null || seenObjects.has(openBrace)) continue
    seenObjects.add(openBrace)
    const closeBrace = matchingBrace(code, mask, openBrace)
    if (closeBrace === null) continue

    const { keys, hasSpread } = inspectTopLevelObjectProps(code, mask, openBrace, closeBrace)
    if (hasSpread) continue
    if (!keys.has('role') || !keys.has('content')) continue

    const roleExpr = keys.get('role') || ''
    const mentionsAssistant = /['"]assistant['"]/.test(roleExpr)
    const mentionsTool = /['"]tool['"]/.test(roleExpr)
    if (!mentionsAssistant && !mentionsTool) continue

    const line = lineOf(keyIdx)
    const evidence = code.split('\n')[line - 1]?.trim() || 'role: ...'

    if (mentionsAssistant && !keys.has('source') && !opts.hasAssistantNormalizer) {
      hits.push({
        line,
        evidence,
        why: '构造了 `role: \'assistant\'` 的消息对象（含 `content`）但未提供 `source: { kind: \'model\', provider, model }`；DSH `LlmRuntime.forAdapter` 会直接读取 `message.source.replayState` 并抛出 `TypeError`。',
      })
    } else if (mentionsTool && (!keys.has('source') || !keys.has('toolCallId')) && !opts.hasToolNormalizer) {
      const missing = [!keys.has('source') ? '`source`' : null, !keys.has('toolCallId') ? '`toolCallId`' : null].filter(Boolean).join(' 与 ')
      hits.push({
        line,
        evidence,
        why: `构造了 \`role: 'tool'\` 的消息对象（含 \`content\`）但缺少 ${missing}；DSH \`dsh-llm\` 适配器序列化工具结果消息时依赖该字段。`,
      })
    }
  }
  return hits
}

/**
 * 找消费 DSH llm.stream 时把 `text-delta` / `reasoning-delta` 的 `.text` 错写成 `.delta` 的静默丢字错误。
 * @param {string} code 文本
 * @param {Uint8Array} mask 掩码
 * @param {(idx: number) => number} lineOf 行号定位
 * @returns {Array<{ line: number, evidence: string, why: string }>}
 */
export function findWrongLlmStreamChunkFields(code, mask, lineOf) {
  const hits = []
  const re = /\b([A-Za-z_$][\w$]*)\s*(?:\?\.)?\.\s*type\s*===\s*['"](text-delta|reasoning-delta)['"]/g
  let m
  while ((m = re.exec(code)) !== null) {
    if (!inCode(mask, m.index)) continue
    const varName = m[1]
    const chunkType = m[2]
    const line = lineOf(m.index)
    // 取当前行及紧随其后的最多 4 行（同一 if 块内），检查是否读了 <varName>.delta 且未读 <varName>.text
    const lines = code.split('\n')
    const windowText = lines.slice(line - 1, Math.min(lines.length, line + 4)).join('\n')
    const deltaRe = new RegExp(`\\b${varName}\\s*(?:\\?\\.)?\\.\\s*delta\\b`)
    const textRe = new RegExp(`\\b${varName}\\s*(?:\\?\\.)?\\.\\s*text\\b`)
    if (deltaRe.test(windowText) && !textRe.test(windowText)) {
      hits.push({
        line,
        evidence: lines[line - 1]?.trim() || m[0],
        why: `消费 \`${chunkType}\` 分支读取了 \`${varName}.delta\`，但 DSH \`StreamChunk\` 的实际字段是 \`${varName}.text\`——这会导致流式输出静默为空。`,
      })
    }
  }
  return hits
}
