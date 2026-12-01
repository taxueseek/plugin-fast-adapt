#!/usr/bin/env node
// plugin-audit.mjs —— 第 6 步（可选）：插件性能与架构审计，升级时顺带做优化。
//
// 四个正交维度，从 100 分往下扣：
//   performance    同步 I/O 阻塞、无上限文件读取（OOM 防护）
//   resilience     强依赖非核心宿主包、peer 范围拒绝 prerelease
//   contextBudget  工具注册的 Schema/描述体积
//   lifecycle      事件监听与定时器缺清理（重载泄漏）
//
// 与第一代裸正则审计的区别：检测全部走 lib/scanner.mjs 的状态机，
// 注释和字符串里的同名词不算命中（实测教训：初版 12 处命中全误报）。
//
// 可选 --guide：接入官方 upgrade-guide 交叉（与 code-scan 同源），
// 把「已移除包强 import」「旧 API 使用」映射成 resilience 建议并附官方修法，
// 实现「升级时顺带审计 + 按新版本给架构建议」。

import fs from 'node:fs'
import path from 'node:path'
import { printJson, scanSource, satisfiesRange, packageBase, parseVersion, isDshHostPackage, isPluginForm } from './lib/scanner.mjs'
import { findSourceFiles, pickScanRoots, scanPluginFromGuideRoot } from './code-scan.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { packageOnHost, resolvePackageSubpathOnHost } from './lib/host-scope.mjs'
import { probeHostCapabilities } from './lib/host-capabilities.mjs'
import { scanStandards, standardsScore, STANDARDS_RULES, collectPackageScriptRoles, isStandaloneCliFile } from './lib/standards.mjs'
import { readPackageJsonStrict } from './lib/package-json.mjs'
import { HOST_PRESENCE } from './lib/run-states.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'
import { RISKY_IMPORTS } from './lib/upstream-packages.mjs'
import { writeRunLog, toolStamp, RUN_KIND } from './lib/runlog.mjs'

const STANDARDS_RULES_LENGTH = STANDARDS_RULES.length
// 编译/打包后的巨型产物（如 lib/client.js 4.9MB/12.8 万行 esbuild 捆绑包，或压缩单行包）：
// 逐字符词法扫描与 2 万+ 字符串约定漂移正则耗时 250~700ms，且打包产物不适用源码级
// 性能/生命周期规则；仅保留轻量的 import 抽取以维持 resilience 缺包核查不降级。
const COMPILED_BUNDLE_BYTES = 128 * 1024
const MINIFIED_AVG_LINE_LEN = 300

function isCompiledBundle(rel, source) {
  if (source.length <= COMPILED_BUNDLE_BYTES) return false
  const posixRel = rel.split(path.sep).join('/')
  if (/(?:^|\/)(?:lib|dist)\//.test(posixRel)) return true
  let lines = 1
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) lines++
  }
  return source.length / lines > MINIFIED_AVG_LINE_LEN
}

function extractImportsFast(source) {
  const imports = []
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"\n]{1,200})['"]/g
  let m
  while ((m = re.exec(source)) !== null) {
    imports.push({ source: m[1], kind: 'value' })
  }
  return imports
}

// 上游已移除或非核心、不该被普通插件强 import 的包：真源在 lib/upstream-packages.mjs
// （与 env-doctor 的「覆盖层残留」共用同一张去留表，上游再移除一个包只改那里）

// 浏览器端共享模块表（由前端 ModuleLoader / PLATFORM_MODULES 在浏览器运行时提供，
// 物理上不作为 Node 包存在于 @deepseek-ai/dsh/node_modules 下）
const CLIENT_PLATFORM_MODULES = new Set([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  '@deepseek-ai/dsh-client-ui-primitives',
])

const SYNC_IO_CALLS = new Set(['readFileSync', 'writeFileSync', 'appendFileSync', 'execFileSync', 'execSync'])
const READ_APIS = new Set(['readFile', 'createReadStream'])

// 宿主安装目录的 lib 全文（懒加载，一次进程只读一遍）。
// 描述漂移检查用：约定字符串在宿主代码里零命中 → 可能是消亡约定。
// 探测不到宿主或读取失败返回 null（检查静默跳过，不阻塞审计）。
let hostLibTextCache = null
let hostLibTextResolved = false
function getHostLibText() {
  if (hostLibTextResolved) return hostLibTextCache
  hostLibTextResolved = true
  try {
    const host = findGlobalDsh()
    const libDir = host?.location ? path.join(host.location, 'lib') : null
    if (!libDir || !fs.existsSync(libDir)) return (hostLibTextCache = null)
    const parts = []
    let total = 0
    for (const entry of fs.readdirSync(libDir)) {
      if (!entry.endsWith('.js')) continue
      const text = fs.readFileSync(path.join(libDir, entry), 'utf8')
      total += text.length
      if (total > 32 * 1024 * 1024) break // 超大宿主按已读部分判断，避免无界读取
      parts.push(text)
    }
    return (hostLibTextCache = parts.join('\n'))
  } catch {
    return (hostLibTextCache = null)
  }
}

// 宿主版本线只跟随 @deepseek-ai/dsh 及其 dsh-* 套件子包；同 scope 的库
// （@deepseek-ai/schemastery、@deepseek-ai/cordis）有自己的版本线，
// 拿宿主版本去套它们的 peer 范围会给出「^0.2.1-rc.3」这种错到离谱的建议。
// 谓词本体在 lib/scanner.mjs（isDshHostPackage），run.mjs 的窗口计算同源复用。

// peer 修补建议：对每个不含目标宿主的 peer 范围，给出「与目标同三元组的 caret 线」
// 替换写法，且必须先用 satisfiesRange 自验证覆盖目标——验证不过的写法不给
// （旧版推荐的 ">=x.y.z-0" 全收写法就是被自家 tuple 规则证伪的）。
// 只做「生成」，不自动改包：改用户 package.json 是不可逆写，留给用户确认后落。
export function peerPatchFor(pkg, targetVersion) {
  if (!targetVersion || !pkg?.peerDependencies) return []
  const patches = []
  for (const [name, range] of Object.entries(pkg.peerDependencies)) {
    const r = String(range)
    if (!isDshHostPackage(name) || r.includes('*')) continue
    if (satisfiesRange(targetVersion, r)) continue
    const pv = parseVersion(targetVersion)
    const candidate = pv.pre
      ? `^${pv.major}.${pv.minor}.${pv.patch}-${pv.pre}`
      : `^${pv.major}.${pv.minor}.${pv.patch}`
    if (!satisfiesRange(targetVersion, candidate)) continue
    patches.push({ package: name, from: r, to: candidate, verified: true })
  }
  return patches
}

// 准入账本修补建议（吸纳上游 DSH-0.2.2-J1-01 / PR #286 / PR #295）：
// 宿主安装器与启动器会校验 package.json 中的 dsh.compatibility.dsh、
// dsh.compatibility.dshReleases 与 engines.dsh，未覆盖目标宿主版本会触发准入拦截或告警。
export function compatPatchFor(pkg, targetVersion) {
  if (!targetVersion || !pkg || typeof pkg !== 'object') return []
  const patches = []
  const pv = parseVersion(targetVersion)
  const caretTarget = pv.pre
    ? `^${pv.major}.${pv.minor}.${pv.patch}-${pv.pre}`
    : `^${pv.major}.${pv.minor}.${pv.patch}`

  const buildCandidateRange = (rawRange) => {
    const r = String(rawRange).trim()
    const appended = r ? `${r} || ${caretTarget}` : caretTarget
    if (satisfiesRange(targetVersion, appended)) return appended
    if (satisfiesRange(targetVersion, caretTarget)) return caretTarget
    return null
  }

  const compatDsh = pkg.dsh?.compatibility?.dsh
  if (typeof compatDsh === 'string' && !compatDsh.includes('*') && !satisfiesRange(targetVersion, compatDsh)) {
    const to = buildCandidateRange(compatDsh)
    if (to) {
      patches.push({ field: 'dsh.compatibility.dsh', from: compatDsh, to, verified: true })
    }
  }

  const releases = pkg.dsh?.compatibility?.dshReleases
  if (releases && typeof releases === 'object' && !Array.isArray(releases)) {
    const bareTarget = String(targetVersion).replace(/^v/, '')
    if (releases[bareTarget] !== 'compatible') {
      patches.push({
        field: `dsh.compatibility.dshReleases.${bareTarget}`,
        from: releases[bareTarget] ?? null,
        to: 'compatible',
        verified: true,
      })
    }
  }

  const enginesDsh = pkg.engines?.dsh
  if (typeof enginesDsh === 'string' && !enginesDsh.includes('*') && !satisfiesRange(targetVersion, enginesDsh)) {
    const to = buildCandidateRange(enginesDsh)
    if (to) {
      patches.push({ field: 'engines.dsh', from: enginesDsh, to, verified: true })
    }
  }

  return patches
}

const UNMANAGED_LISTENER_CHAINS = new Set([
  'process.on',
  'process.addListener',
  'window.addEventListener',
  'document.addEventListener',
  'globalThis.addEventListener',
  'fs.watch',
  'chokidar.watch',
])

const EXEMPT_ON_RECEIVERS = new Set(['ctx', 'context', 'req', 'res', 'request', 'response'])

function hasUnmanagedDotOnCall(scanned, callNames) {
  if (!callNames.has('on')) return false
  return scanned.memberAccess.some((m) => {
    if (m.member !== 'on') return false
    const receiverTail = (m.object || '').split('.').pop()
    return Boolean(receiverTail) && !EXEMPT_ON_RECEIVERS.has(receiverTail)
  })
}

function hasUnmanagedSetInterval(scanned) {
  if (!scanned._lexical) return false
  const { code, mask } = scanned._lexical
  const timerRe = /(?:^|[^.\w$])setInterval\s*\(/g
  let m
  while ((m = timerRe.exec(code)) !== null) {
    const idx = m.index + m[0].indexOf('setInterval')
    if (mask[idx] === 0) return true
  }
  return false
}

function stripYamlComment(line) {
  let quoteChar = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quoteChar === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quoteChar = ''
      continue
    }
    if (quoteChar === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1
          continue
        }
        quoteChar = ''
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      quoteChar = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

function analyzePatchYamlJs(patchContent) {
  const forbiddenHits = []
  const disabledLiteralHits = []
  const stack = []
  const lines = patchContent.split(/\r?\n/)

  for (let idx = 0; idx < lines.length; idx += 1) {
    const cleaned = stripYamlComment(lines[idx])
    if (!cleaned.trim()) continue

    const mapMatch = cleaned.match(/^(\s*)(-\s+)?([A-Za-z0-9_-]+)\s*:(.*)$/)
    if (mapMatch) {
      const dashPrefix = mapMatch[2] || ''
      const dashIndent = mapMatch[1].length
      const keyIndent = dashIndent + dashPrefix.length
      const popLevel = dashPrefix ? dashIndent : keyIndent
      while (stack.length > 0 && stack[stack.length - 1].indent >= popLevel) {
        stack.pop()
      }
      stack.push({ indent: keyIndent, key: mapMatch[3] })
    } else {
      const lineIndent = cleaned.search(/\S/)
      while (stack.length > 0 && stack[stack.length - 1].indent > lineIndent) {
        stack.pop()
      }
    }

    if (!cleaned.includes('!!js')) continue

    if (stack.some((item) => item.key === 'config')) continue

    const currentKey = stack.length > 0 ? stack[stack.length - 1].key : '(root)'
    if (currentKey === 'disabled') {
      const exprBody = (cleaned.match(/!!js(?:\s+(.*))?$/)?.[1] || '').trim()
      if (/^(?:true|false)\b/i.test(exprBody)) {
        disabledLiteralHits.push({ line: idx + 1, key: 'disabled', expr: exprBody })
      }
      continue
    }

    forbiddenHits.push({ line: idx + 1, key: currentKey })
  }

  return { forbiddenHits, disabledLiteralHits }
}

export function auditPlugin(pluginDir, { scanResult = null, targetVersion = null, hostLibText = undefined, hostInfo = undefined, capabilities = undefined } = {}) {
  const root = path.resolve(pluginDir)
  const pkgPath = path.join(root, 'package.json')
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`找不到 package.json: ${pkgPath}`)
  }

  // 严格读：读不出来就抛，不静默降级。BOM 与语法错误在这里各自有明确报错，
  // 不再级联成「找不到宿主」或「体检 100 分」这种不指向根因的症状。
  const pkg = readPackageJsonStrict(pkgPath)
  // 目标形态：插件形态才适用 Cordis 生命周期规则；纯工具仓（如本工具自审）
  // 被 Cordis 规则扫会产出「对普通脚本建议 ctx.effect」一类形态错配的噪音。
  const pluginForm = isPluginForm(pkg)
  const report = {
    plugin: `${pkg.name}@${pkg.version}`,
    root,
    targetForm: pluginForm ? 'plugin' : 'tool',
    scores: { performance: 100, resilience: 100, contextBudget: 100, lifecycle: 100, standards: 100 },
    findings: [],
  }

  const deduct = (dimension, min, points) => {
    report.scores[dimension] = Math.max(min, report.scores[dimension] - points)
  }

  // 核心 peer 依赖防污染检查（吸纳 DSH-0.2.1-J1-01 / J1-18）：
  // 1. cordis、@deepseek-ai/cordis、@deepseek-ai/dsh 与未加作用域的裸 schemastery 在 dependencies 中保持 P0 阻断；
  // 2. 已加作用域的 @deepseek-ai/schemastery 在 Cordis 4.1+ 通过 Standard Schema 校验配置，不会仅因重复安装触发 instanceof 失效，降为 P1 契约建议。
  if (pluginForm && pkg.dependencies && typeof pkg.dependencies === 'object') {
    const STRICT_PEER_PKGS = new Set(['cordis', 'schemastery', '@deepseek-ai/dsh', '@deepseek-ai/cordis'])
    const strictPolluted = Object.keys(pkg.dependencies).filter((d) => STRICT_PEER_PKGS.has(d))
    if (strictPolluted.length > 0) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'HIGH',
        priority: 'P0',
        file: 'package.json',
        title: `核心 Peer 依赖被错误声明在 dependencies 中 (${strictPolluted.join(', ')})`,
        detail:
          'cordis、@deepseek-ai/cordis 与 @deepseek-ai/dsh 应声明在 peerDependencies（或 devDependencies 用于单测），在 dependencies 中会导致多实例符号分裂与服务隔离异常；裸包名 schemastery 为上游已废弃包名，请迁移至 @deepseek-ai/schemastery（DSH-0.2.1-J1-01 / J1-18）。',
      })
      deduct('resilience', 50, 20)
    }

    if (Object.hasOwn(pkg.dependencies, '@deepseek-ai/schemastery')) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'MEDIUM',
        priority: 'P1',
        file: 'package.json',
        title: '宿主共享依赖 @deepseek-ai/schemastery 建议移至 peerDependencies',
        detail:
          '按宿主发布规范（docs/user/develop/basic/publish.md），@deepseek-ai/schemastery 属于宿主共享包，建议放在 peerDependencies 与 devDependencies，避免插件私装重复副本及 .volatile() 扩展版本漂移（Cordis 4.1+ 已改用 Standard Schema 校验 Config，不会仅因此触发校验失效）。',
      })
      deduct('resilience', 80, 10)
    }
  }

  // 供应链审计：检查 package.json 是否声明了非标的安装钩子脚本（吸纳 dsh-plugin-security-review / dshscan）
  if (pluginForm && pkg.scripts && (pkg.scripts.postinstall || pkg.scripts.preinstall)) {
    const hook = pkg.scripts.postinstall ? 'postinstall' : 'preinstall'
    report.findings.push({
      dimension: 'resilience',
      severity: 'MEDIUM',
      priority: 'P1',
      file: 'package.json',
      title: `检测到 ${hook} 安装脚本钩子 (供应链审计风险)`,
      detail: 'DSH 插件规范推荐纯静态免脚本安装，外部包安装钩子容易触发安全沙箱拦截或多平台构建失败，建议移入构建阶段。',
    })
    deduct('resilience', 70, 10)
  }

  // 挂载层审计：检查 cordis.patch.yml 的 !!js 使用边界（仅放行注释、config 子树与引号式 disabled JS 表达式）
  const patchFile = path.join(root, 'cordis.patch.yml')
  if (fs.existsSync(patchFile)) {
    try {
      const patchContent = fs.readFileSync(patchFile, 'utf8')
      const { forbiddenHits, disabledLiteralHits } = analyzePatchYamlJs(patchContent)
      if (forbiddenHits.length > 0) {
        const hitDesc = forbiddenHits.map((h) => `L${h.line}(${h.key})`).join(', ')
        report.findings.push({
          dimension: 'resilience',
          severity: 'HIGH',
          priority: 'P0',
          file: 'cordis.patch.yml',
          title: '检测到禁止的 !!js 动态配置表达式',
          detail: `cordis-plugin-loader 的 validateOptions 仅允许 config 与 disabled 字段使用表达式，其余条目元数据（id/name/group/inject/isolate/intercept）必须为静态字面量；命中位置: ${hitDesc}。`,
        })
        deduct('resilience', 50, 20)
      }
      if (disabledLiteralHits.length > 0) {
        const hitDesc = disabledLiteralHits.map((h) => `L${h.line}(!!js ${h.expr})`).join(', ')
        report.findings.push({
          dimension: 'resilience',
          severity: 'MEDIUM',
          priority: 'P1',
          file: 'cordis.patch.yml',
          title: 'cordis.patch.yml 的 disabled 使用了非表达式的 !!js 字面量',
          detail: `disabled 若需静态开关请直接写布尔值 true/false，或使用带引号的 JS 表达式字符串（如 !!js "ctx.get('profileContext')?.name !== 'desktop'"）；命中位置: ${hitDesc}。`,
        })
        deduct('resilience', 70, 10)
      }
    } catch {}
  }

  const roots = pickScanRoots(root)
  const files = roots.flatMap((r) => findSourceFiles(r))
  const hostLibTextResolved = hostLibText !== undefined ? hostLibText : getHostLibText()
  const hostInfoResolved = hostInfo !== undefined ? hostInfo : findGlobalDsh()
  const targetVersionResolved = targetVersion || scanResult?.window?.targetVersion || null
  const capabilitiesResolved = capabilities !== undefined
    ? capabilities
    : hostInfoResolved && (!targetVersionResolved || targetVersionResolved === hostInfoResolved.version)
      ? probeHostCapabilities(hostInfoResolved, { appPath: hostInfoResolved.appPath ?? null })
      : null
  report.capabilities = capabilitiesResolved
    ? {
        nodeRange: capabilitiesResolved.nodeRange ?? null,
        reactMajor: capabilitiesResolved.reactMajor ?? null,
        reactRange: capabilitiesResolved.reactRange ?? null,
        toolRegistry: capabilitiesResolved.toolRegistry ?? null,
        clientStaticModules: [...(capabilitiesResolved.clientStaticModules ?? [])],
        sources: capabilitiesResolved.sources ?? null,
      }
    : null
  const scriptRoles = collectPackageScriptRoles(pkg)
  const clientExternals = new Set([
    ...CLIENT_PLATFORM_MODULES,
    ...(capabilitiesResolved?.clientStaticModules ?? []),
    ...(Array.isArray(pkg.dsh?.client?.external) ? pkg.dsh.client.external : []),
    ...(Array.isArray(pkg.dsh?.client?.inject) ? pkg.dsh.client.inject : []),
  ])

  // 常设规则检测要复用同一批源码，避免第二轮读盘
  const sourceFiles = []
  for (const file of files) {
    const rel = path.relative(root, file)
    const normRel = rel.split(path.sep).join('/')
    const isClientFile = /(?:^|[\\/])(?:client|web|ui)(?:[\\/]|\.|$)|\.client\.[jt]sx?$|\.tsx$/i.test(rel)
    const source = fs.readFileSync(file, 'utf8')
    const bundled = isCompiledBundle(rel, source)
    const standaloneCli = isStandaloneCliFile(normRel, source, scriptRoles)
    const scanned = bundled
      ? { imports: extractImportsFast(source), calls: [], memberAccess: [], strings: [] }
      : scanSource(source)
    if (!bundled) {
      sourceFiles.push({ file: normRel, source, lexical: scanned._lexical, standaloneCli })
    }

    const callNames = new Set(scanned.calls.map((c) => c.name))
    const memberNames = new Set(scanned.memberAccess.map((m) => m.member))
    const chainNames = new Set(scanned.memberAccess.map((m) => m.chain))
    const importSources = new Set(scanned.imports.map((i) => i.source))

    // 维度 1：内存与 I/O 防护
    const syncHits = [...callNames].filter((c) => SYNC_IO_CALLS.has(c))
    if (syncHits.length && !/node:test|\.test\.|tests?\/|scripts?\//.test(rel)) {
      report.findings.push({
        dimension: 'performance',
        severity: 'MEDIUM',
        file: rel,
        title: `生产代码出现同步 I/O (${syncHits.join(', ')})`,
        detail: '高频路径上的同步 I/O 会阻塞宿主事件循环，建议改异步 I/O 或移出热路径。',
      })
      deduct('performance', 60, 10)
    }

    if (chainNames.has('fs.readFile') || chainNames.has('fs.createReadStream')) {
      const hasCap = scanned.strings.some((s) => /max.*bytes|sizeLimit|byteLimit|1024\s*\*\s*1024/i.test(s.value))
      if (!hasCap) {
        report.findings.push({
          dimension: 'performance',
          severity: 'LOW',
          file: rel,
          title: '文件读取缺少显式字节上限',
          detail: '读未知来源文件时建议加 maxBytes 一类上限守卫，防止超大文件把宿主进程吃穿。',
        })
        deduct('performance', 70, 5)
      }
    }

    // 维度 2：契约弹性（强依赖已移除/非核心包）
    // import type 是纯编译期引用（scanner 已标 kind），运行时零依赖——
    // 「装载必炸」只对 value import 成立，type 引用最多报 info 提示编译期风险。
    const isValueImport = (imp) => imp.kind !== 'type'
    const risky = [...importSources.values()].filter((s) => {
      if (!RISKY_IMPORTS.has(s) && !RISKY_IMPORTS.has(packageBase(s))) return false
      return scanned.imports.some((imp) => imp.source === s && isValueImport(imp))
    })
    const riskyTypeOnly = [...importSources.values()].filter((s) => {
      if (!RISKY_IMPORTS.has(s) && !RISKY_IMPORTS.has(packageBase(s))) return false
      return !risky.includes(s)
    })
    if (risky.length) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'HIGH',
        file: rel,
        title: `强 import 已移除或非核心宿主包 (${risky.join(', ')})`,
        detail: '改用 ctx.get("<service>") 弱依赖探测，服务不存在时静默降级；强依赖会在新宿主上直接装载失败。',
      })
      deduct('resilience', 50, 20)
    } else if (riskyTypeOnly.length) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'INFO',
        file: rel,
        title: `类型引用已移除或非核心宿主包 (${riskyTypeOnly.join(', ')})`,
        detail: 'import type 不参与运行时装载，不会让插件挂掉；但宿主删掉类型导出后 tsc 会红，跟进宿主时顺手把类型改为本地声明或弱类型。',
      })
    }

    // 维度 2 补强（方案 B 本地契约）：核对引用的 @deepseek-ai/* 套件包在本地宿主中是否存在
    // 排除浏览器端共享模块表（CLIENT_PLATFORM_MODULES）与客户端半显式声明的 external/inject 模块，
    // 它们由前端 window.__ModuleLoader__ 在浏览器运行时提供，不作为 Node 包存在于宿主 node_modules。
    if (hostInfoResolved?.location) {
      const dshPackages = [...importSources.values()].filter((s) => {
        const base = packageBase(s)
        if (CLIENT_PLATFORM_MODULES.has(base) || (isClientFile && clientExternals.has(base))) return false
        return (
          base.startsWith('@deepseek-ai/') &&
          base !== '@deepseek-ai/dsh' &&
          !RISKY_IMPORTS.has(base) &&
          base !== pkg.name &&
          scanned.imports.some((imp) => imp.source === s && isValueImport(imp))
        )
      })
      for (const rawPkg of dshPackages) {
        const base = packageBase(rawPkg)
        const check = hostInfoResolved.asarPackages
          ? {
              status: hostInfoResolved.asarPackages.has(base) ? HOST_PRESENCE.PRESENT : HOST_PRESENCE.ABSENT,
              checkedWhere: `app.asar/dsh/node_modules/${base}`,
            }
          : packageOnHost(base, hostInfoResolved)
        if (check.status === HOST_PRESENCE.ABSENT) {
          report.findings.push({
            dimension: 'resilience',
            severity: 'HIGH',
            file: rel,
            title: `引用了本地宿主不存在的套件包 (${base})`,
            detail: `该包在当前本地宿主 (${hostInfoResolved.version || '未知版本'}) 中物理不存在（检查位置: ${check.checkedWhere}）。请核对宿主改动或改用替代包（如 @deepseek-ai/dsh-official-bundles）。`,
          })
          deduct('resilience', 50, 15)
        } else if (!hostInfoResolved.asarPackages && rawPkg !== base) {
          // 子路径导出面校验（publint/attw 同构）：静态拦截 ERR_PACKAGE_PATH_NOT_EXPORTED
          const subCheck = resolvePackageSubpathOnHost(rawPkg, hostInfoResolved)
          if (subCheck.reason === 'subpath-not-exported') {
            report.findings.push({
              dimension: 'resilience',
              severity: 'HIGH',
              priority: 'P0',
              file: rel,
              title: `导入了宿主包未公开的子路径 (${rawPkg})`,
              detail: `包 ${base} 的 package.json#exports 未导出 "${subCheck.subpath}"，运行时必抛 ERR_PACKAGE_PATH_NOT_EXPORTED（已公开导出: ${subCheck.publicSubpaths.join(', ') || '仅根入口'}）。请改用公开入口或核对上游适配版本。`,
            })
            deduct('resilience', 50, 20)
          }
        }
      }
    }

    // 维度 2 补强（吸纳上游 PR #288）：提示词模板已移除变量 {{cwd}} 检测
    // 0.2.1+ 的 @deepseek-ai/dsh-system-prompt 对未注册的 {{variable}} 直接抛错阻断会话启动。
    if (scanned.strings.some((s) => /\{\{\s*cwd\s*\}\}/.test(s.value))) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'HIGH',
        file: rel,
        title: '检测到已移除的提示词模板变量 {{cwd}}',
        detail: '0.2.1+ 宿主的 @deepseek-ai/dsh-system-prompt 已移除 {{cwd}} 并在插值时对未注册变量直接抛错（unknown prompt variable "{{cwd}}"），会导致会话启动失败。',
      })
      deduct('resilience', 50, 15)
    }

    // 维度 3：上下文常驻预算
    const registersTool = callNames.has('registerTool') || chainNames.has('tools.register') || chainNames.has('tools.add')
    if (registersTool && source.length > 30000) {
      report.findings.push({
        dimension: 'contextBudget',
        severity: 'LOW',
        file: rel,
        title: '工具注册所在文件偏大，Schema 体积值得检查',
        detail: '工具 description 会常驻每轮上下文，建议精炼；长用法说明放参考文档或按需返回。',
      })
      deduct('contextBudget', 80, 5)
    }

    // 描述漂移提示（2026-10-25 实测新增，INFO 不扣分）：
    // 工具描述里写的宿主路径约定（如 .dsh-filess/...）若在宿主安装目录全文零命中，
    // 很可能是旧版宿主消亡的约定——模型照它传参会全线失败（taxue-dsh-artisan 实测）。
    // 只认「后面跟 / 的路径形约定」：.dsh- 前缀同时是生态通用的 CSS 类名前缀
    // （.dsh-ta-card 一类），无斜杠即收会把插件自己的样式名全误报进来。
    // 宿主可能把约定放在文档层而非代码，所以只提示、要人工确认。
    const conventions = new Set()
    for (const s of scanned.strings) {
      for (const m of s.value.matchAll(/\.dsh-[a-z][\w-]*(?=\/)/g)) conventions.add(m[0])
    }
    if (conventions.size > 0 && hostLibTextResolved !== null) {
      for (const conv of conventions) {
        if (!hostLibTextResolved.includes(conv)) {
          report.findings.push({
            dimension: 'resilience',
            severity: 'INFO',
            file: rel,
            title: `工具描述里的宿主路径约定 ${conv} 在宿主代码零命中`,
            detail: '可能是旧版宿主消亡的约定（照它行动会失败），也可能约定写在宿主文档/指令层而非代码；请到官方仓库或实际宿主确认后再决定改不改描述。',
          })
        }
      }
    }

    // 维度 4：生命周期清理（仅适用 Cordis 宿主插件模块，跳过独立 Node CLI / bin 子进程脚本）
    if (pluginForm && !standaloneCli) {
      const hasUnmanagedListener =
        [...chainNames].some((c) => UNMANAGED_LISTENER_CHAINS.has(c)) ||
        hasUnmanagedDotOnCall(scanned, callNames) ||
        hasUnmanagedSetInterval(scanned)
      if (hasUnmanagedListener) {
        // clearTimeout 与 clearInterval 同样是清理标记：白描插件实测，
        // 子进程超时定时器经 finish() 收口 clearTimeout，旧标记表漏了它仍被报
        const hasCleanup =
          memberNames.has('dispose') || callNames.has('clearInterval') || callNames.has('clearTimeout') || callNames.has('off') || chainNames.has('effect.dispose')
        // effect 判断走状态机（memberAccess）：注释里写 ctx.effect 不算真用了
        const usesEffect = memberNames.has('effect')
        if (!hasCleanup && !usesEffect) {
          report.findings.push({
            dimension: 'lifecycle',
            severity: 'MEDIUM',
            priority: 'P1',
            file: rel,
            title: '事件监听或定时器未绑定清理逻辑',
            detail: 'Cordis 插件重载时未清理的外部监听（如 process.on / addEventListener / watch）与原生 setInterval 会泄漏，建议注册进 ctx.effect 或提供 dispose。',
          })
          deduct('lifecycle', 65, 15)
        }
      }

      // 维度 4 补强：顶层模块单例状态防泄漏（与监听检查平级，避免收窄监听器后漏检）
      const topState = source.match(/^(?:let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:null|\[\]|\{\}|new\s+(?:Map|Set)\b)/m)
      if (topState && !memberNames.has('dispose') && !memberNames.has('off') && !chainNames.has('effect.dispose')) {
        report.findings.push({
          dimension: 'lifecycle',
          severity: 'LOW',
          priority: 'P2',
          file: rel,
          title: `检测到模块顶层单例状态 (${topState[1]})，重载时需防残留`,
          detail: 'Cordis 插件在宿主热重载或重新激活时不会重新求值模块顶层；若顶层定义了缓存/计数器等可变状态，建议在 dispose 或 apply 时重置。',
        })
        deduct('lifecycle', 85, 5)
      }
    }
  }

  // peer 范围核查（2026-10-25 实测复盘重写）。
  // 旧启发式看「范围里有没有 -0」就报 HIGH，但它推荐的 ">=0.1.0-0 <0.3.0"
  // 按真实 semver 根本收不下 0.2.1-rc.3（prerelease tuple 规则），建议自证其误。
  // 现在的做法：拿到目标宿主版本后用 satisfiesRange 真算——
  //   覆盖了        → 不报（写法看着再怪也不是问题）
  //   没覆盖        → INFO（本生态 bundle 安装不跑 npm peer 解析，官方插件自己的
  //                    范围在严格 semver 下同样收不下 rc 线宿主，这是声明性约定；
  //                    只提示「声明与事实不符」，不扣分），建议先经 satisfiesRange
  //                    自验证再输出，验证不过的写法不给
  //   拿不到 target → 不报（无法判定，宁可沉默不伪造）
  if (targetVersionResolved && pkg.peerDependencies) {
    const mismatches = []
    let suggested = null
    for (const [name, range] of Object.entries(pkg.peerDependencies)) {
      const r = String(range)
      if (!isDshHostPackage(name) || r.includes('*')) continue
      if (satisfiesRange(targetVersionResolved, r)) continue
      if (suggested === null) {
        // 自验证建议：给出「与目标同三元组的 caret 线」写法，先算再给——
        // 验证不过的写法不给（旧版推荐的 -0 全收写法就是在这里被自家 tuple 知识证伪的）。
        const pv = parseVersion(targetVersionResolved)
        const candidate = pv.pre
          ? `^${pv.major}.${pv.minor}.${pv.patch}-${pv.pre}`
          : `^${pv.major}.${pv.minor}.${pv.patch}`
        if (satisfiesRange(targetVersionResolved, candidate)) suggested = candidate
      }
      mismatches.push(`${name}: "${r}"`)
    }
    if (mismatches.length > 0) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'INFO',
        file: 'package.json',
        title: `${String(mismatches.length)} 个 peer 窗口按严格 semver 不含目标宿主 ${targetVersionResolved}`,
        detail:
          `${mismatches.join('、')}——satisfiesRange("${targetVersionResolved}", 范围) = false，prerelease tuple 规则要求版本与某个带 prerelease 的比较器同三元组。` +
          `本生态 bundle 安装不强制 peer（官方插件自己的范围同样收不下 rc 线宿主），此为声明性提示不扣分。` +
          (suggested
            ? `要精确声明支持线可写 "${suggested}"（已用 satisfiesRange 验证可覆盖 ${targetVersionResolved}）；多代宿主并行走 || 列举，官方惯例见 dsh-plugin-subscriptions。`
            : '未能构造出可验证的替代写法，请人工核对官方插件声明。'),
      })
    }
  }

  // 维度 2 补强（吸纳上游 PR #267）：Bundle Resolution Shadow 检测
  // 宿主加载器在解析 bundle 时优先读取宿主主包安装树下的内置包。若第三方插件包名
  // 与宿主内置包同名，会导致 profile 中的本地插件被宿主内置实现静默遮蔽。
  if (hostInfoResolved?.location && pkg.name) {
    const shadowCheck = packageOnHost(pkg.name, hostInfoResolved)
    if (shadowCheck.status === 'present' && shadowCheck.checkedWhere) {
      const isSelf = path.resolve(shadowCheck.checkedWhere) === root
      if (!isSelf) {
        report.findings.push({
          dimension: 'resilience',
          severity: 'HIGH',
          file: 'package.json',
          title: `检测到宿主官方同名 Bundle 遮蔽风险 (Bundle Resolution Shadow: ${pkg.name})`,
          detail: `宿主官方安装位已存在同名内置包（位置: ${shadowCheck.checkedWhere}）。DSH 加载器会优先加载官方版本，导致当前插件被静默覆盖失效。建议更换插件名称或避免占用官方套件命名空间。`,
        })
        deduct('resilience', 50, 20)
      }
    }
  }

  // 新版本感知：有 code-scan 结果时交叉出「适配未完成项 + 官方修法」。
  // package 命中若已被宿主实测判为 present / host-present（包还在），「装载必炸」不成立，
  // 不再按 HIGH 扣分——只把真正 absent/unknown 的当确认项。
  if (scanResult && typeof scanResult === 'object' && scanResult.findingCount > 0) {
    const byKind = { package: [], member: [], code: [] }
    for (const f of scanResult.findings || []) {
      ;(byKind[f.kind] || (byKind[f.kind] = [])).push(f)
    }
    const isHostPresent = (f) => f.verified === 'present' || f.verified === 'host-present'
    const confirmedPackages = byKind.package.filter((f) => !isHostPresent(f))
    const refutedPackages = byKind.package.length - confirmedPackages.length
    if (confirmedPackages.length) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'HIGH',
        file: confirmedPackages.map((f) => f.file).join(', '),
        title: `目标版本已移除的包仍在 import (${[...new Set(confirmedPackages.map((f) => f.symbol))].join(', ')})`,
        detail: '官方 upgrade-guide 声称移除且宿主实测不存在（或无法核实时按声明处理）；migration 字段里有官方修法。',
      })
      deduct('resilience', 50, 20)
    }
    if (refutedPackages > 0) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'INFO',
        file: byKind.package.filter(isHostPresent).map((f) => f.file).join(', '),
        title: `${String(refutedPackages)} 个包命中经宿主实测证伪（包仍在宿主，guide 只是提及）`,
        detail: '已降级为 info，不扣分；详情见 code-scan 的 verificationNote，建议人工核对 guide 原文的变更主体。',
      })
    }
    report.versionAdvice = {
      window: scanResult.window,
      findingCount: scanResult.findingCount,
      unresolved: byKind,
      note: '命中是官方指南锚点；package 类已叠加宿主实测核查（host-present 证伪项降级 info）。',
    }
  } else if (scanResult && typeof scanResult === 'object') {
    report.versionAdvice = { window: scanResult.window, findingCount: 0, note: '目标版本区间内无官方破坏性变更命中，可直接进入性能与架构审计。' }
  }

  // 准入账本核查（吸纳上游 DSH-0.2.2-J1-01 / PR #286 / PR #295）：
  // 宿主在安装与启动阶段检查 dsh.compatibility.dsh / dsh.compatibility.dshReleases / engines.dsh。
  const compatPatch = compatPatchFor(pkg, targetVersionResolved)
  if (compatPatch.length > 0) {
    const hasRangeMismatch = compatPatch.some((p) => p.field === 'dsh.compatibility.dsh' || p.field === 'engines.dsh')
    report.findings.push({
      dimension: 'resilience',
      severity: hasRangeMismatch ? 'MEDIUM' : 'INFO',
      file: 'package.json',
      title: `准入账本 dsh.compatibility / engines.dsh 未覆盖目标宿主 ${targetVersionResolved}`,
      detail:
        `待更新字段：${compatPatch.map((p) => `${p.field}: "${p.from ?? ''}" → "${p.to}"`).join('；')}。` +
        `宿主安装器与启动器会校验准入账本（DSH-0.2.2-J1-01），建议同步更新 compatPatch。`,
    })
    if (hasRangeMismatch) deduct('resilience', 70, 10)
  }

  // 客户端 React 运行时核查：读宿主 Web 前端的实际 React 声明，不按 DSH 版本阈值猜。
  const requiredReactMajor = capabilitiesResolved?.reactMajor
  if (requiredReactMajor && requiredReactMajor >= 19) {
    const hostRangeMatch = String(capabilitiesResolved.reactRange || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/)
    const requiredReact = hostRangeMatch
      ? `${hostRangeMatch[1]}.${hostRangeMatch[2]}.${hostRangeMatch[3] ?? 0}`
      : `${requiredReactMajor}.0.0`
    const recommendedReactRange = capabilitiesResolved.reactRange || `^${requiredReactMajor}.0.0`
    const reactCheckGroups = [
      { field: 'dependencies', names: ['react', 'react-dom'] },
      { field: 'peerDependencies', names: ['react', 'react-dom'] },
      { field: 'devDependencies', names: ['react', 'react-dom', '@types/react', '@types/react-dom'] },
    ]
    const reactBundledOld = []
    const reactRangeOld = []
    for (const { field, names } of reactCheckGroups) {
      const bag = pkg[field]
      if (!bag || typeof bag !== 'object') continue
      for (const depName of names) {
        const range = bag[depName]
        if (typeof range !== 'string' || !range.trim() || range.includes('*')) continue
        if (!satisfiesRange(requiredReact, range)) {
          const entry = `${field}.${depName}: "${range}"`
          if (field === 'dependencies') reactBundledOld.push(entry)
          else reactRangeOld.push(entry)
        }
      }
    }
    if (reactBundledOld.length > 0) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'HIGH',
        file: 'package.json',
        title: `客户端插件在 dependencies 中绑定了非 React ${requiredReactMajor} 版本 (${reactBundledOld.join(', ')})`,
        detail:
          `宿主 ${targetVersionResolved || hostInfoResolved?.version || '未知版本'} 的客户端运行时为 React ${requiredReactMajor}，自带旧版 React 副本创建的元素无法在新运行时下渲染。` +
          `请将 react / react-dom 保持为浏览器构建 external，并移至 peerDependencies: "${recommendedReactRange}"。`,
      })
      deduct('resilience', 50, 20)
    }
    if (reactRangeOld.length > 0) {
      report.findings.push({
        dimension: 'resilience',
        severity: 'MEDIUM',
        file: 'package.json',
        title: `客户端 React 依赖/类型声明未覆盖 React ${requiredReactMajor} (${reactRangeOld.join(', ')})`,
        detail:
          `宿主 ${targetVersionResolved || hostInfoResolved?.version || '未知版本'} 的客户端运行在 React ${requiredReactMajor} 上。` +
          `建议将 react 与 react-dom 设为 "${recommendedReactRange}"，同步升级 @types/react 与 @types/react-dom，并运行 tsc 核验类型变更。`,
      })
      deduct('resilience', 75, 10)
    }
  }

  // 维度 5：上游常设规则（不随版本变的硬要求）。
  // 与四维分开算、再一起平均：常设规则的命中不该被性能分稀释，也不该反过来淹没版本命中。
  // 只跑机械可判的常设规则（lib/standards.mjs 的表，条数以该表为准），需要意图判断的一律留给 review 车道人工核对。
  const standardsResult = scanStandards(root, { files: sourceFiles, pkg })
  report.standards = {
    entry: standardsResult.entry,
    exportNames: standardsResult.exportNames,
    ruleCount: STANDARDS_RULES_LENGTH,
    findingCount: standardsResult.findings.length,
  }
  for (const f of standardsResult.findings) report.findings.push(f)
  report.scores.standards = standardsScore(standardsResult.findings)

  report.overallScore = Math.round(
    (report.scores.performance +
      report.scores.resilience +
      report.scores.contextBudget +
      report.scores.lifecycle +
      report.scores.standards) /
      5
  )
  report.scannedFiles = files.length
  report.peerPatch = peerPatchFor(pkg, targetVersionResolved)
  report.compatPatch = compatPatch

  // 统一计算 priorityCounts 与为缺少 priority 的 finding 补齐默认映射
  report.priorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 }
  for (const f of report.findings) {
    if (!f.priority) {
      if (f.severity === 'HIGH' || f.severity === 'CRITICAL') {
        f.priority = f.title.includes('Shadow') || f.title.includes('准入账本') ? 'P1' : 'P0'
      } else if (f.severity === 'MEDIUM') {
        f.priority = 'P1'
      } else if (f.severity === 'LOW') {
        f.priority = 'P2'
      } else {
        f.priority = 'P3'
      }
    }
    if (report.priorityCounts[f.priority] !== undefined) {
      report.priorityCounts[f.priority]++
    }
  }

  return report
}

if (isMainEntry(import.meta.url)) {
  const cliStartedAt = Date.now()
  const args = process.argv.slice(2)
  // 拼错的开关此前被静默吞掉，照常对 cwd 跑体检（2026-11-29 实测）。
  // --guide 后面的三个位置参数不以 - 开头，不受影响。
  const AUDIT_USAGE = '用法: node plugin-audit.mjs <plugin-dir> [--guide <guide-root> <local-ver> <target-ver>] [--compact] [--peer-patch]'
  if (args.includes('--help') || args.includes('-h')) {
    process.stderr.write(`${AUDIT_USAGE}\n`)
    process.exit(0)
  }
  const unknownFlag = findUnknownFlag(args, ['--guide', '--peer-patch', '--compact'])
  if (unknownFlag) usageError(AUDIT_USAGE, `未知参数「${unknownFlag}」`)
  const guideFlag = args.indexOf('--guide')
  const peerPatchFlag = args.includes('--peer-patch')
  const compactFlag = args.includes('--compact')

  // --guide 后跟 3 个位置参数（root/local/target），不能算插件目录
  const positional = (list) => list.filter((a) => !a.startsWith('--'))
  const targetDir =
    guideFlag === -1
      ? positional(args)[0] || null
      : positional(args.slice(0, guideFlag))[0] || positional(args.slice(guideFlag + 4))[0] || null

  let scanResult = null
  if (guideFlag !== -1) {
    const guideRoot = args[guideFlag + 1]
    const localVersion = args[guideFlag + 2] || null
    const targetVersion = args[guideFlag + 3] || null
    if (!guideRoot || !fs.existsSync(guideRoot)) {
      usageError(AUDIT_USAGE, `--guide 的指南目录不存在: ${guideRoot ?? '(缺参)'}`)
    }
    scanResult = scanPluginFromGuideRoot(targetDir, guideRoot, { localVersion, targetVersion })
  }

  let report
  try {
    report = auditPlugin(targetDir || process.cwd(), { scanResult })
  } catch (err) {
    process.stderr.write(`执行异常: ${err.message}\n`)
    process.exit(1)
  }

  // 结论留痕（kind=audit）：单独跑体检也进运行日志，回答「哪天用哪版工具给哪个插件
  // 打了几分」。只留结论与 P0/P1 条目标题，不带长证据文本。这类记录没有跑完整
  // 代码扫描与冒烟，run.mjs 的账本直通与 run-log doctor 都不认它（见 lib/runlog.mjs）。
  const auditedDir = path.resolve(targetDir || process.cwd())
  const at = report.plugin.lastIndexOf('@')
  writeRunLog({
    kind: RUN_KIND.AUDIT,
    time: new Date().toISOString(),
    durationMs: Date.now() - cliStartedAt,
    plugin: { name: report.plugin.slice(0, at), version: report.plugin.slice(at + 1), dir: auditedDir },
    ...toolStamp(),
    host: { version: findGlobalDsh()?.version ?? null },
    audit: { overallScore: report.overallScore, scores: report.scores, priorityCounts: report.priorityCounts, scannedFiles: report.scannedFiles, targetForm: report.targetForm },
    // --guide 形态顺带跑了代码扫描：命中数照实带，但「critical/high 合计」是 run.mjs
    // 的派生口径，这里不另算一份，留 null。
    scan: scanResult ? { findingCount: scanResult.findingCount ?? scanResult.findings?.length ?? 0, bySeverity: scanResult.bySeverity ?? null } : null,
    blockers: report.findings
      .filter((f) => f.priority === 'P0' || f.priority === 'P1')
      .map((f) => ({ priority: f.priority, dimension: f.dimension, severity: f.severity, file: f.file, title: f.title })),
  })

  if (compactFlag) {
    // --compact 是机器可读通道：peer 修补建议走 stderr，stdout 只出 JSON
    if (peerPatchFlag) {
      if (!report.peerPatch.length) {
        process.stderr.write('\npeer 修补: 无需改动（所有范围都已覆盖目标宿主）\n')
      } else {
        process.stderr.write('\npeer 修补（已用 satisfiesRange 自验证，人工确认后改 package.json）:\n')
        for (const p of report.peerPatch) {
          process.stderr.write(`  ${p.package}: "${p.from}" → "${p.to}"\n`)
        }
      }
    }
    const compactReport = {
      plugin: report.plugin,
      overallScore: report.overallScore,
      scores: report.scores,
      priorityCounts: report.priorityCounts,
      blockers: report.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1').map((f) => ({
        priority: f.priority,
        dimension: f.dimension,
        file: f.file,
        title: f.title,
        detail: f.detail,
      })),
      peerPatch: report.peerPatch?.length ? report.peerPatch : undefined,
      compatPatch: report.compatPatch?.length ? report.compatPatch : undefined,
    }
    printJson(compactReport)
    process.exit(0)
  }

  printJson(report)

  process.stderr.write(
    `\n插件: ${report.plugin}（扫 ${report.scannedFiles} 个文件）\n` +
    `总分: ${report.overallScore}/100 — 性能 ${report.scores.performance} / 弹性 ${report.scores.resilience} / 上下文预算 ${report.scores.contextBudget} / 生命周期 ${report.scores.lifecycle} / 常设规则 ${report.scores.standards}\n` +
    (report.targetForm === 'tool' ? '形态: 工具仓（无生态依赖）——生命周期维度按 Cordis 插件语义不适用，未检查\n' : '') +
    `发现: ${report.findings.length} 项\n` +
    (report.versionAdvice ? `版本交叉: ${report.versionAdvice.note}\n` : '')
  )
}
