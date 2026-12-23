#!/usr/bin/env node
// plugin-audit.mjs —— 五维插件性能/弹性/预算/生命周期/常设规则审计与 peer/compat 建议。
import fs from 'node:fs'
import path from 'node:path'
import { printJson, satisfiesRange, packageBase, parseVersion, compareVersions, isDshHostPackage, isPluginForm } from './lib/scanner.mjs'
import { scanPluginFromGuideRoot } from './code-scan.mjs'
import { createPluginSnapshot, extractImportsFast } from './lib/plugin-snapshot.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { packageOnHost, resolvePackageSubpathOnHost, hasHostPackage } from './lib/host-scope.mjs'
import { probeHostCapabilities } from './lib/host-capabilities.mjs'
import { scanStandards, standardsScore, STANDARDS_RULES, collectPackageScriptRoles, isStandaloneCliFile } from './lib/standards.mjs'
import { readPackageJsonStrict } from './lib/package-json.mjs'
import { HOST_PRESENCE } from './lib/run-states.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'
import { RISKY_IMPORTS } from './lib/upstream-packages.mjs'
import { writeRunLog, toolStamp, RUN_KIND } from './lib/runlog.mjs'

const CLIENT_PLATFORM_MODULES = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'])
const HEAVY_CLIENT_UI_INJECTS = new Set([
  '@deepseek-ai/dsh-client-ui-conversation',
  '@deepseek-ai/dsh-client-ui-settings',
  '@deepseek-ai/dsh-client-ui-plugin-manager',
  '@deepseek-ai/dsh-client-ui-model-selection',
])
const RPC_CLIENT_INJECTS = new Set(['configForms', 'remote', 'remote.credentials', 'remote.pluginManager'])
const SYNC_IO_CALLS = new Set(['readFileSync', 'writeFileSync', 'appendFileSync', 'execFileSync', 'execSync'])
const UNMANAGED_LISTENER_CHAINS = new Set(['process.on', 'process.addListener', 'window.addEventListener', 'document.addEventListener', 'globalThis.addEventListener', 'fs.watch', 'chokidar.watch'])
const EXEMPT_ON_RECEIVERS = new Set(['ctx', 'context', 'req', 'res', 'request', 'response'])
const STRICT_PEER_PKGS = new Set(['cordis', 'schemastery', '@deepseek-ai/dsh', '@deepseek-ai/cordis'])

let hostLibTextCache = null, hostLibTextResolved = false
function getHostLibText() {
  if (hostLibTextResolved) return hostLibTextCache
  hostLibTextResolved = true
  try {
    const libDir = findGlobalDsh()?.location ? path.join(findGlobalDsh().location, 'lib') : null
    if (!libDir || !fs.existsSync(libDir)) return (hostLibTextCache = null)
    const parts = []
    let total = 0
    for (const e of fs.readdirSync(libDir)) {
      if (!e.endsWith('.js')) continue
      const text = fs.readFileSync(path.join(libDir, e), 'utf8')
      if ((total += text.length) > 32 * 1024 * 1024) break
      parts.push(text)
    }
    return (hostLibTextCache = parts.join('\n'))
  } catch { return (hostLibTextCache = null) }
}

const caretOf = (ver) => {
  const pv = parseVersion(ver)
  return pv.pre ? `^${pv.major}.${pv.minor}.${pv.patch}-${pv.pre}` : `^${pv.major}.${pv.minor}.${pv.patch}`
}

export function peerPatchFor(pkg, targetVersion) {
  if (!targetVersion || !pkg?.peerDependencies) return []
  const cand = caretOf(targetVersion)
  if (!satisfiesRange(targetVersion, cand)) return []
  return Object.entries(pkg.peerDependencies)
    .filter(([n, r]) => isDshHostPackage(n) && !String(r).includes('*') && !satisfiesRange(targetVersion, String(r)))
    .map(([pkgName, r]) => ({ package: pkgName, from: String(r), to: cand, verified: true }))
}

export function compatPatchFor(pkg, targetVersion) {
  if (!targetVersion || !pkg || typeof pkg !== 'object') return []
  const patches = [], caretTarget = caretOf(targetVersion)
  const buildRange = (raw) => {
    const r = String(raw).trim(), appended = r ? `${r} || ${caretTarget}` : caretTarget
    return satisfiesRange(targetVersion, appended) ? appended : satisfiesRange(targetVersion, caretTarget) ? caretTarget : null
  }
  const checkField = (field, raw) => {
    if (typeof raw === 'string' && !raw.includes('*') && !satisfiesRange(targetVersion, raw)) {
      const to = buildRange(raw)
      if (to) patches.push({ field, from: raw, to, verified: true })
    }
  }
  checkField('dsh.compatibility.dsh', pkg.dsh?.compatibility?.dsh)
  const releases = pkg.dsh?.compatibility?.dshReleases
  if (releases && typeof releases === 'object' && !Array.isArray(releases)) {
    const bare = String(targetVersion).replace(/^v/, '')
    if (releases[bare] !== 'compatible') patches.push({ field: `dsh.compatibility.dshReleases.${bare}`, from: releases[bare] ?? null, to: 'compatible', verified: true })
  }
  checkField('engines.dsh', pkg.engines?.dsh)
  return patches
}

const hasUnmanagedDotOnCall = (scanned, callNames) => callNames.has('on') && scanned.memberAccess.some((m) => {
  if (m.member !== 'on') return false
  const tail = (m.object || '').split('.').pop()
  return Boolean(tail) && !EXEMPT_ON_RECEIVERS.has(tail)
})

function hasUnmanagedSetInterval(scanned) {
  if (!scanned._lexical) return false
  const { code, mask } = scanned._lexical
  for (const m of code.matchAll(/(?:^|[^.\w$])setInterval\s*\(/g)) {
    if (mask[m.index + m[0].indexOf('setInterval')] === 0) return true
  }
  return false
}

// 静态/动态 import 与 require 三种形态的 child_process 引入；只做原始文本预筛，不触发词法扫描。
const CHILD_PROCESS_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"](?:node:)?child_process['"]/

/** 沿 Node 解析规则从引用文件所在目录逐级向上找 node_modules/<包名>/package.json，找到给目录，找不到给 null。 */
function resolvesFromPlugin(fromDir, pkgName) {
  const segs = String(pkgName).split('/')
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const cand = path.join(dir, 'node_modules', ...segs)
    try { if (fs.existsSync(path.join(cand, 'package.json'))) return cand } catch {}
    if (path.dirname(dir) === dir) return null
  }
}

/**
 * 开发依赖是否跟上了宿主的 React 主版本。开发依赖只决定本地构建与类型检查用哪一版：
 * @types/react "~19.3.2" 对宿主 19.3.1 只是类型比运行时新一个补丁号，按严格 semver 判「不覆盖」会让
 * 同一个插件在 web 端判健康、在桌面端判需优化（2026-12-18 实录 8 条）。判据：任一 `||` 分支的下界
 * 主版本等于宿主主版本，或该分支覆盖 <主版本>.0.0。解析不出下界时回退严格判定。
 */
function devRangeCoversMajor(range, major) {
  for (const clause of String(range).split('||')) {
    const lower = clause.trim().match(/^(?:[\^~>=v\s]*)?(\d+)(?:\.(\d+))?/)
    if (!lower) continue
    if (Number(lower[1]) === major || satisfiesRange(`${major}.0.0`, clause.trim())) return true
  }
  return false
}

function stripYamlComment(line) {
  let q = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q === '"') { if (ch === '\\') i++; else if (ch === '"') q = '' }
    else if (q === "'") { if (ch === "'") { if (line[i + 1] === "'") i++; else q = '' } }
    else if (ch === "'" || ch === '"') q = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  return line
}

function analyzePatchYamlJs(patchContent) {
  const forbiddenHits = [], disabledLiteralHits = [], stack = []
  patchContent.split(/\r?\n/).forEach((raw, idx) => {
    const cleaned = stripYamlComment(raw)
    if (!cleaned.trim()) return
    const m = cleaned.match(/^(\s*)(-\s+)?([A-Za-z0-9_-]+)\s*:(.*)$/)
    if (m) {
      const dash = m[2] || '', dInd = m[1].length, kInd = dInd + dash.length, pop = dash ? dInd : kInd
      while (stack.length && stack[stack.length - 1].indent >= pop) stack.pop()
      stack.push({ indent: kInd, key: m[3] })
    } else {
      const ind = cleaned.search(/\S/)
      while (stack.length && stack[stack.length - 1].indent > ind) stack.pop()
    }
    if (!cleaned.includes('!!js') || stack.some((x) => x.key === 'config')) return
    const key = stack.length ? stack[stack.length - 1].key : '(root)'
    if (key === 'disabled') {
      const body = (cleaned.match(/!!js(?:\s+(.*))?$/)?.[1] || '').trim()
      if (/^(?:true|false)\b/i.test(body)) disabledLiteralHits.push({ line: idx + 1, key: 'disabled', expr: body })
    } else forbiddenHits.push({ line: idx + 1, key })
  })
  return { forbiddenHits, disabledLiteralHits }
}

export function auditPlugin(pluginDir, { scanResult = null, targetVersion = null, hostLibText = undefined, hostInfo = undefined, capabilities = undefined, snapshot = null } = {}) {
  const root = path.resolve(pluginDir), pkgPath = path.join(root, 'package.json')
  if (!fs.existsSync(pkgPath)) throw new Error(`找不到 package.json: ${pkgPath}`)
  const pkg = readPackageJsonStrict(pkgPath)
  const pluginForm = isPluginForm(pkg)
  const report = {
    plugin: `${pkg.name}@${pkg.version}`, root, targetForm: pluginForm ? 'plugin' : 'tool',
    scores: { performance: 100, resilience: 100, contextBudget: 100, lifecycle: 100, standards: 100 },
    findings: [],
  }
  const deduct = (dim, min, pts) => { report.scores[dim] = Math.max(min, report.scores[dim] - pts) }
  const add = (dim, sev, file, title, detail, extra = {}) => report.findings.push({ dimension: dim, severity: sev, file, title, detail, ...extra })

  if (pluginForm && pkg.dependencies && typeof pkg.dependencies === 'object') {
    const strictPolluted = Object.keys(pkg.dependencies).filter((d) => STRICT_PEER_PKGS.has(d))
    if (strictPolluted.length) {
      add('resilience', 'HIGH', 'package.json', `核心 Peer 依赖被错误声明在 dependencies 中 (${strictPolluted.join(', ')})`, 'cordis、@deepseek-ai/cordis 与 @deepseek-ai/dsh 应声明在 peerDependencies（或 devDependencies 用于单测），裸包名 schemastery 请迁移至 @deepseek-ai/schemastery。', { priority: 'P0' })
      deduct('resilience', 50, 20)
    }
    if (Object.hasOwn(pkg.dependencies, '@deepseek-ai/schemastery')) {
      add('resilience', 'MEDIUM', 'package.json', '宿主共享依赖 @deepseek-ai/schemastery 建议移至 peerDependencies', '按宿主发布规范（docs/user/develop/basic/publish.md），@deepseek-ai/schemastery 属于宿主共享包，建议放在 peerDependencies 与 devDependencies，避免插件私装重复副本及 .volatile() 扩展版本漂移（Cordis 4.1+ 已改用 Standard Schema 校验 Config，不会仅因此触发校验失效）。', { priority: 'P1' })
      deduct('resilience', 80, 10)
    }
  }
  if (pluginForm && (pkg.scripts?.postinstall || pkg.scripts?.preinstall)) {
    const hook = pkg.scripts.postinstall ? 'postinstall' : 'preinstall'
    add('resilience', 'MEDIUM', 'package.json', `检测到 ${hook} 安装脚本钩子 (供应链审计风险)`, 'DSH 插件规范推荐纯静态免脚本安装，建议移入构建阶段。', { priority: 'P1' })
    deduct('resilience', 70, 10)
  }

  const patchFile = path.join(root, 'cordis.patch.yml')
  if (fs.existsSync(patchFile)) {
    try {
      const { forbiddenHits, disabledLiteralHits } = analyzePatchYamlJs(fs.readFileSync(patchFile, 'utf8'))
      if (forbiddenHits.length) {
        add('resilience', 'HIGH', 'cordis.patch.yml', '检测到禁止的 !!js 动态配置表达式', `仅允许 config 与 disabled 字段使用表达式；命中位置: ${forbiddenHits.map((h) => `L${h.line}(${h.key})`).join(', ')}。`, { priority: 'P0' })
        deduct('resilience', 50, 20)
      }
      if (disabledLiteralHits.length) {
        add('resilience', 'MEDIUM', 'cordis.patch.yml', 'cordis.patch.yml 的 disabled 使用了非表达式的 !!js 字面量', `disabled 若需静态开关请直接写布尔值 true/false，或使用带引号的 JS 表达式字符串（如 !!js "ctx.get('profileContext')?.name !== 'desktop'"）；命中位置: ${disabledLiteralHits.map((h) => `L${h.line}(!!js ${h.expr})`).join(', ')}。`, { priority: 'P1' })
        deduct('resilience', 70, 10)
      }
    } catch (err) {
      // 补丁读不到（或分析失败）时不能当「无禁止表达式」：不 add、不扣分，只如实披露没核查这一路。
      report.unreadablePatch = { file: 'cordis.patch.yml', error: String(err?.code || err?.message || err) }
    }
  }

  const snap = snapshot || createPluginSnapshot(root)
  const hostLibTextResolved = hostLibText !== undefined ? hostLibText : getHostLibText()
  const hostInfoResolved = hostInfo !== undefined ? hostInfo : findGlobalDsh()
  const targetVer = targetVersion || scanResult?.window?.targetVersion || null
  const caps = capabilities !== undefined ? capabilities
    : hostInfoResolved && (!targetVer || targetVer === hostInfoResolved.version)
      ? probeHostCapabilities(hostInfoResolved, { appPath: hostInfoResolved.appPath ?? null }) : null
  report.capabilities = caps ? { nodeRange: caps.nodeRange ?? null, reactMajor: caps.reactMajor ?? null, reactRange: caps.reactRange ?? null, toolRegistry: caps.toolRegistry ?? null, clientStaticModules: [...(caps.clientStaticModules ?? [])], sources: caps.sources ?? null } : null

  const scriptRoles = collectPackageScriptRoles(pkg)
  const clientExternals = new Set([...CLIENT_PLATFORM_MODULES, ...(caps?.clientStaticModules ?? []), ...(Array.isArray(pkg.dsh?.client?.external) ? pkg.dsh.client.external : []), ...(Array.isArray(pkg.dsh?.client?.inject) ? pkg.dsh.client.inject : [])])
  const sourceFiles = []
  const clientBootInfo = { hasSidebar: false, entries: [] }
  const clientExportTarget = typeof pkg.exports?.['./client'] === 'string'
    ? pkg.exports['./client'].replace(/^\.\//, '')
    : (typeof pkg.exports?.['./client']?.default === 'string' ? pkg.exports['./client'].default.replace(/^\.\//, '') : null)

  // 独立进程垫片：被本包另一个文件按「文件名字面量」引用、引用方导入 child_process、且自身没有被任何文件
  // import 的源文件，是 spawn 出去的子进程脚本（2026-12-18 实录：dsh-agy-link dist/mcp-sanitize.mjs 由
  // dist/index.js 按名落盘后拉起，在子进程里挂 SIGINT/SIGTERM，被「外部生命周期资源未闭环注销」判 HIGH）。
  // 它不装载进宿主，进程退出即释放：生命周期配对与模块顶层状态两条规则对它不成立。入口文件不算垫片。
  const spawnedHelperNames = new Set(), importedNames = new Set()
  for (const entry of snap.entries) {
    // 相对说明符三种形态都算被 import：from、动态 import()、require，外加不带 from 的副作用导入 import './x'
    const specs = extractImportsFast(entry.source).map((i) => i.source)
    for (const m of entry.source.matchAll(/\bimport\s*['"]([^'"\n]{1,200})['"]/g)) specs.push(m[1])
    for (const spec of specs) if (spec.startsWith('.')) importedNames.add(path.basename(spec))
    if (!CHILD_PROCESS_IMPORT.test(entry.source)) continue
    for (const s of (entry.bundled ? entry.scanFull() : entry.scanAudit()).strings) {
      if (/^[A-Za-z0-9_.@/-]+\.(?:mjs|cjs|js|ts)$/.test(s.value)) spawnedHelperNames.add(path.basename(s.value))
    }
  }
  const isSpawnedHelper = (entry) => {
    const base = path.basename(entry.rel)
    return !scriptRoles.entryFiles.has(entry.normRel) && spawnedHelperNames.has(base) && !importedNames.has(base) && !importedNames.has(base.replace(/\.[^.]+$/, ''))
  }

  for (const entry of snap.entries) {
    const { rel, normRel, source, bundled } = entry
    const isClientFile = /(?:^|[\\/])(?:client|web|ui)(?:[\\/]|\.|$)|\.client\.[jt]sx?$|\.tsx$/i.test(rel)
    // .d.ts 整体只参与类型检查、不产生运行时代码；其中不带 import type 关键字的值形态导入
    // 同样是编译期引用（2026-12-18 dsh-llm-fallbacks/dist/gateway.d.ts 误报实录）。
    const isTypeDeclaration = /\.d\.ts$/i.test(rel)
    const isRuntimeImport = (i) => i.kind !== 'type' && !isTypeDeclaration
    const standaloneCli = isStandaloneCliFile(normRel, source, scriptRoles)
    const separateProcess = standaloneCli || isSpawnedHelper(entry)
    const scanned = entry.scanAudit()
    if (!bundled) sourceFiles.push({ file: normRel, source, lexical: scanned._lexical, standaloneCli, separateProcess })

    const callNames = new Set(scanned.calls.map((c) => c.name))
    const memberNames = new Set(scanned.memberAccess.map((m) => m.member))
    const chainNames = new Set(scanned.memberAccess.map((m) => m.chain))
    const importSources = new Set(scanned.imports.map((i) => i.source))

    if (pluginForm && pkg.dsh?.client && !/node:test|\.test\.|tests?\/|__tests__\//.test(normRel)) {
      const hasSidebarHere = scanned.strings.some((s) => s.value === 'sidebar.panellist')
      if (hasSidebarHere) clientBootInfo.hasSidebar = true
      const isClientEntry = Boolean(clientExportTarget && normRel === clientExportTarget)
      if (isClientFile || isClientEntry || hasSidebarHere || /-client\.[jt]sx?$/i.test(normRel)) {
        const topInjectMatch = source.match(/(?:export\s+)?const\s+inject\s*=\s*\[([^\]]*)\]/)
        const topInjects = topInjectMatch
          ? [...topInjectMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
          : []
        const hasEagerHttpImport = /\bimport\s*\(\s*['"]\/[^'"]+['"]\s*\)/.test(source)
        clientBootInfo.entries.push({
          rel, normRel, isClientEntry,
          hasSidebarHere, topInjects, hasEagerHttpImport,
        })
      }
    }

    const syncHits = [...callNames].filter((c) => SYNC_IO_CALLS.has(c))
    if (syncHits.length && !/node:test|\.test\.|tests?\/|scripts?\//.test(rel)) {
      add('performance', 'MEDIUM', rel, `生产代码出现同步 I/O (${syncHits.join(', ')})`, '高频路径同步 I/O 会阻塞宿主事件循环，建议改异步 I/O。')
      deduct('performance', 60, 10)
    }
    if ((chainNames.has('fs.readFile') || chainNames.has('fs.createReadStream')) && !scanned.strings.some((s) => /max.*bytes|sizeLimit|byteLimit|1024\s*\*\s*1024/i.test(s.value))) {
      add('performance', 'LOW', rel, '文件读取缺少显式字节上限', '读未知来源文件时建议加 maxBytes 上限守卫。')
      deduct('performance', 70, 5)
    }

    const risky = [...importSources].filter((s) => (RISKY_IMPORTS.has(s) || RISKY_IMPORTS.has(packageBase(s))) && scanned.imports.some((i) => i.source === s && isRuntimeImport(i)))
    const riskyType = [...importSources].filter((s) => (RISKY_IMPORTS.has(s) || RISKY_IMPORTS.has(packageBase(s))) && !risky.includes(s))
    if (risky.length) {
      add('resilience', 'HIGH', rel, `强 import 已移除或非核心宿主包 (${risky.join(', ')})`, '改用 ctx.get("<service>") 弱依赖探测，服务不存在时静默降级。')
      deduct('resilience', 50, 20)
    } else if (riskyType.length) {
      add('resilience', 'INFO', rel, `类型引用已移除或非核心宿主包 (${riskyType.join(', ')})`, 'import type 不参与运行时装载，不会让插件挂掉；但宿主删掉类型导出后 tsc 会红，跟进宿主时顺手把类型改为本地声明或弱类型。')
    }

    if (hostInfoResolved?.location) {
      for (const rawPkg of [...importSources].filter((s) => {
        const b = packageBase(s)
        return !CLIENT_PLATFORM_MODULES.has(b) && !(isClientFile && clientExternals.has(b)) && b.startsWith('@deepseek-ai/') && b !== '@deepseek-ai/dsh' && !RISKY_IMPORTS.has(b) && b !== pkg.name && scanned.imports.some((i) => i.source === s && isRuntimeImport(i))
      })) {
        const base = packageBase(rawPkg)
        const check = hostInfoResolved.asarPackages
          ? { status: hasHostPackage(hostInfoResolved.asarPackages, base) ? HOST_PRESENCE.PRESENT : HOST_PRESENCE.ABSENT, checkedWhere: `app.asar/dsh/node_modules/${base}` }
          : packageOnHost(base, hostInfoResolved)
        if (check.status === HOST_PRESENCE.ABSENT) {
          // 宿主包面没有 ≠ 装载会失败：先沿 Node 解析规则从引用文件逐级向上找，插件自带的 peer 副本、
          // profile 共享农场都能解析到（2026-12-18 实录：web 端 @deepseek-ai/dsh-hooks-claude-code 引用的
          // dsh-hook-protocol 装在同 profile 的 node_modules 里、插件正常运行，却被判 HIGH 高危；
          // 桌面端同一引用确实无处可解析，仍是 HIGH）。
          const localCopy = resolvesFromPlugin(path.dirname(entry.file), base)
          if (localCopy) {
            add('resilience', 'INFO', rel, `引用了非宿主包面的 @deepseek-ai 包 (${base})`, `该包不在本地宿主 (${hostInfoResolved.version || '未知版本'}) 的包面里（检查位置: ${check.checkedWhere}），但从插件目录可解析到 ${localCopy}——装载不会因此失败；留意这份副本与宿主的版本漂移。`)
          } else {
            add('resilience', 'HIGH', rel, `引用了本地宿主不存在的套件包 (${base})`, `该包在当前本地宿主 (${hostInfoResolved.version || '未知版本'}) 中物理不存在（检查位置: ${check.checkedWhere}）。`)
            deduct('resilience', 50, 15)
          }
        } else if (!hostInfoResolved.asarPackages && rawPkg !== base) {
          const sub = resolvePackageSubpathOnHost(rawPkg, hostInfoResolved)
          if (sub.reason === 'subpath-not-exported') {
            add('resilience', 'HIGH', rel, `导入了宿主包未公开的子路径 (${rawPkg})`, `包 ${base} 的 package.json#exports 未导出 "${sub.subpath}"（已公开导出: ${sub.publicSubpaths.join(', ') || '仅根入口'}）。`, { priority: 'P0' })
            deduct('resilience', 50, 20)
          }
        }
      }
    }

    if (scanned.strings.some((s) => /\{\{\s*cwd\s*\}\}/.test(s.value))) {
      add('resilience', 'HIGH', rel, '检测到已移除的提示词模板变量 {{cwd}}', '0.2.1+ 宿主已移除 {{cwd}} 并对未注册变量直接抛错。')
      deduct('resilience', 50, 15)
    }
    if ((callNames.has('registerTool') || chainNames.has('tools.register') || chainNames.has('tools.add')) && source.length > 30000) {
      add('contextBudget', 'LOW', rel, '工具注册所在文件偏大，Schema 体积值得检查', '工具 description 常驻每轮上下文，建议精炼。')
      deduct('contextBudget', 80, 5)
    }
    if (hostLibTextResolved !== null) {
      const convs = new Set()
      for (const s of scanned.strings) for (const m of s.value.matchAll(/\.dsh-[a-z][\w-]*(?=\/)/g)) convs.add(m[0])
      for (const c of convs) if (!hostLibTextResolved.includes(c)) add('resilience', 'INFO', rel, `工具描述里的宿主路径约定 ${c} 在宿主代码零命中`, '可能是旧版宿主消亡的约定，请核对官方仓库或实际宿主。')
    }

    if (pluginForm && !separateProcess) {
      const hasListener = [...chainNames].some((c) => UNMANAGED_LISTENER_CHAINS.has(c)) || hasUnmanagedDotOnCall(scanned, callNames) || hasUnmanagedSetInterval(scanned)
      if (hasListener && !memberNames.has('dispose') && !callNames.has('clearInterval') && !callNames.has('clearTimeout') && !callNames.has('off') && !chainNames.has('effect.dispose') && !memberNames.has('effect')) {
        add('lifecycle', 'MEDIUM', rel, '事件监听或定时器未绑定清理逻辑', 'Cordis 插件重载时未清理的外部监听与原生 setInterval 会泄漏，建议注册进 ctx.effect 或提供 dispose。', { priority: 'P1' })
        deduct('lifecycle', 65, 15)
      }
      const topState = source.match(/^(?:let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:null|\[\]|\{\}|new\s+(?:Map|Set)\b)/m)
      if (topState && !memberNames.has('dispose') && !memberNames.has('off') && !chainNames.has('effect.dispose')) {
        add('lifecycle', 'LOW', rel, `检测到模块顶层单例状态 (${topState[1]})，重载时需防残留`, 'Cordis 插件重载时不会重新求值模块顶层，建议在 dispose 或 apply 时重置。', { priority: 'P2' })
        deduct('lifecycle', 85, 5)
      }
    }
  }

  if (pluginForm && pkg.dsh?.client && clientBootInfo.hasSidebar) {
    if (pkg.dsh.client.immediately !== true) {
      add('performance', 'MEDIUM', 'package.json', '侧栏插件未声明 dsh.client.immediately: true（延迟加载）', '未设 immediately: true 时 DSH 会延后装载该客户端模块，侧栏图标明显晚于即时插件出现；建议在 package.json 的 dsh.client 中加入 "immediately": true。', { priority: 'P1', rule: 'client-boot-missing-immediately' })
      deduct('performance', 60, 10)
    }
    const heavyInjects = Array.isArray(pkg.dsh.client.inject)
      ? pkg.dsh.client.inject.filter((p) => HEAVY_CLIENT_UI_INJECTS.has(p))
      : []
    if (heavyInjects.length) {
      add('performance', 'MEDIUM', 'package.json', `dsh.client.inject 强依赖重型 UI 包阻塞侧栏首显 (${heavyInjects.join(', ')})`, '侧栏入口只需 slots 即可首帧注册；在 dsh.client.inject 强绑会话/设置等重型 UI 包会拖慢整个客户端模块装载，建议移除非必需 inject 并改为 ctx.slots.inject / 子作用域按需挂载。', { priority: 'P1', rule: 'client-boot-blocking-ui-inject' })
      deduct('performance', 60, 10)
    }
    for (const ce of clientBootInfo.entries) {
      const rpcHits = ce.topInjects.filter((s) => RPC_CLIENT_INJECTS.has(s))
      if (rpcHits.length && (ce.hasSidebarHere || ce.isClientEntry)) {
        add('performance', 'MEDIUM', ce.rel, `客户端顶层 inject 强绑 RPC 服务阻塞首帧 (${rpcHits.join(', ')})`, '顶层 inject 包含远程 RPC/配置服务会导致 apply() 等后端握手完成后才执行，拖慢侧栏图标与主槽位注册；建议顶层仅保留 ["slots"]，把设置页与 RPC 订阅下沉至子作用域 ctx.inject([...])。', { priority: 'P1', rule: 'client-boot-rpc-blocks-sidebar' })
        deduct('performance', 60, 10)
      }
      if (ce.isClientEntry && ce.hasEagerHttpImport && !ce.hasSidebarHere) {
        add('performance', 'MEDIUM', ce.rel, '客户端入口启动期通过网络 import() 延迟挂载侧栏/工作台', '在 apply() 内异步 import 后端静态模块再注册 sidebar.panellist 会把侧栏出图绑定到后端 HTTP 往返；建议在入口同步注册 sidebar.panellist 与懒加载占位组件，仅在用户点击打开面板时再动态 import 主模块。', { priority: 'P1', rule: 'client-boot-eager-import' })
        deduct('performance', 60, 10)
      }
    }
  }

  if (targetVer && pkg.peerDependencies) {
    const mismatches = Object.entries(pkg.peerDependencies)
      .filter(([n, r]) => isDshHostPackage(n) && !String(r).includes('*') && !satisfiesRange(targetVer, String(r)))
      .map(([n, r]) => `${n}: "${r}"`)
    if (mismatches.length) {
      const cand = caretOf(targetVer), sug = satisfiesRange(targetVer, cand) ? cand : null
      // DSH 0.3+ bundle 准入器会直接跳过 peerDependencies 不覆盖当前宿主的插件（2026-12-20 dsh-workbuddy-image 实录），
      // 不再只是 0.2.x 时代的声明性提示：0.3+ 升为 HIGH/P0 并扣弹性分，0.2.x 保持 INFO/P3。
      const strictPeerGate = Boolean(targetVer && compareVersions(targetVer, '0.3.0-alpha.0') >= 0)
      if (strictPeerGate) {
        add('resilience', 'HIGH', 'package.json', `${mismatches.length} 个 peer 窗口不覆盖目标宿主 ${targetVer}（DSH 0.3+ 启动将跳过加载）`, `${mismatches.join('、')}——DSH 0.3+ 准入器会直接跳过未覆盖当前宿主的 bundle。${sug ? `可写 "${sug}"（已用 satisfiesRange 验证可覆盖 ${targetVer}）` : ''}`, { priority: 'P0' })
        deduct('resilience', 50, 20)
      } else {
        add('resilience', 'INFO', 'package.json', `${mismatches.length} 个 peer 窗口按严格 semver 不含目标宿主 ${targetVer}`, `${mismatches.join('、')}——此为声明性提示不扣分。${sug ? `可写 "${sug}"（已用 satisfiesRange 验证可覆盖 ${targetVer}）` : ''}`)
      }
    }
  }

  if (hostInfoResolved?.location && pkg.name) {
    const shadow = packageOnHost(pkg.name, hostInfoResolved)
    if (shadow.status === HOST_PRESENCE.PRESENT && shadow.checkedWhere && path.resolve(shadow.checkedWhere) !== root) {
      add('resilience', 'HIGH', 'package.json', `检测到宿主官方同名 Bundle 遮蔽风险 (Bundle Resolution Shadow: ${pkg.name})`, `宿主官方安装位已存在同名内置包（位置: ${shadow.checkedWhere}），当前插件会被静默覆盖。`)
      deduct('resilience', 50, 20)
    }
  }

  if (scanResult && typeof scanResult === 'object') {
    if (scanResult.findingCount > 0) {
      const byKind = { package: [], member: [], code: [] }
      for (const f of scanResult.findings || []) (byKind[f.kind] || (byKind[f.kind] = [])).push(f)
      const isPres = (f) => f.verified === 'present' || f.verified === 'host-present'
      const confirmed = byKind.package.filter((f) => !isPres(f)), refuted = byKind.package.length - confirmed.length
      if (confirmed.length) {
        add('resilience', 'HIGH', confirmed.map((f) => f.file).join(', '), `目标版本已移除的包仍在 import (${[...new Set(confirmed.map((f) => f.symbol))].join(', ')})`, '官方 upgrade-guide 声称移除且宿主实测不存在，migration 字段里有官方修法。')
        deduct('resilience', 50, 20)
      }
      if (refuted > 0) add('resilience', 'INFO', byKind.package.filter(isPres).map((f) => f.file).join(', '), `${refuted} 个包命中经宿主实测证伪（包仍在宿主，guide 只是提及）`, '已降级为 info，不扣分。')
      report.versionAdvice = { window: scanResult.window, findingCount: scanResult.findingCount, unresolved: byKind, note: '命中是官方指南锚点；package 类已叠加宿主实测核查。' }
    } else report.versionAdvice = { window: scanResult.window, findingCount: 0, note: '目标版本区间内无官方破坏性变更命中，可直接进入性能与架构审计。' }
  }

  const compatPatch = compatPatchFor(pkg, targetVer)
  if (compatPatch.length) {
    const hasRangeMismatch = compatPatch.some((p) => p.field === 'dsh.compatibility.dsh' || p.field === 'engines.dsh')
    add('resilience', hasRangeMismatch ? 'MEDIUM' : 'INFO', 'package.json', `准入账本 dsh.compatibility / engines.dsh 未覆盖目标宿主 ${targetVer}`, `待更新字段：${compatPatch.map((p) => `${p.field}: "${p.from ?? ''}" → "${p.to}"`).join('；')}。`)
    if (hasRangeMismatch) deduct('resilience', 70, 10)
  }

  const reqReactMajor = caps?.reactMajor
  if (reqReactMajor && reqReactMajor >= 19) {
    const m = String(caps.reactRange || '').match(/(\d+)\.(\d+)(?:\.(\d+))?/)
    const reqReact = m ? `${m[1]}.${m[2]}.${m[3] ?? 0}` : `${reqReactMajor}.0.0`
    const recRange = caps.reactRange || `^${reqReactMajor}.0.0`
    const bundledOld = [], rangeOld = []
    for (const [field, names] of [['dependencies', ['react', 'react-dom']], ['peerDependencies', ['react', 'react-dom']], ['devDependencies', ['react', 'react-dom', '@types/react', '@types/react-dom']]]) {
      const bag = pkg[field]
      if (!bag || typeof bag !== 'object') continue
      for (const dep of names) {
        const r = bag[dep]
        if (typeof r === 'string' && r.trim() && !r.includes('*') && !satisfiesRange(reqReact, r)) {
          if (field === 'devDependencies' && devRangeCoversMajor(r, reqReactMajor)) continue
          ;(field === 'dependencies' ? bundledOld : rangeOld).push(`${field}.${dep}: "${r}"`)
        }
      }
    }
    const reactHost = targetVer || hostInfoResolved?.version || '未知版本'
    if (bundledOld.length) { add('resilience', 'HIGH', 'package.json', `客户端插件在 dependencies 中绑定了非 React ${reqReactMajor} 版本 (${bundledOld.join(', ')})`, `宿主 ${reactHost} 的客户端运行时为 React ${reqReactMajor}，自带旧版 React 副本创建的元素无法在新运行时下渲染。请将 react / react-dom 保持为浏览器构建 external，并移至 peerDependencies: "${recRange}"。`); deduct('resilience', 50, 20) }
    if (rangeOld.length) { add('resilience', 'MEDIUM', 'package.json', `客户端 React 依赖/类型声明未覆盖 React ${reqReactMajor} (${rangeOld.join(', ')})`, `宿主 ${reactHost} 的客户端运行在 React ${reqReactMajor} 上。建议将 react 与 react-dom 设为 "${recRange}"，同步升级 @types/react 与 @types/react-dom，并运行 tsc 核验类型变更。`); deduct('resilience', 75, 10) }
  }

  const stdRes = scanStandards(root, { files: sourceFiles, pkg })
  report.standards = { entry: stdRes.entry, exportNames: stdRes.exportNames, ruleCount: STANDARDS_RULES.length, findingCount: stdRes.findings.length }
  report.findings.push(...stdRes.findings)
  report.scores.standards = standardsScore(stdRes.findings)
  report.overallScore = Math.round((report.scores.performance + report.scores.resilience + report.scores.contextBudget + report.scores.lifecycle + report.scores.standards) / 5)
  report.scannedFiles = snap.entries.length
  report.peerPatch = peerPatchFor(pkg, targetVer)
  report.compatPatch = compatPatch

  report.priorityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 }
  for (const f of report.findings) {
    if (!f.priority) f.priority = (f.severity === 'HIGH' || f.severity === 'CRITICAL') ? (f.title.includes('Shadow') || f.title.includes('准入账本') ? 'P1' : 'P0') : f.severity === 'MEDIUM' ? 'P1' : f.severity === 'LOW' ? 'P2' : 'P3'
    if (report.priorityCounts[f.priority] !== undefined) report.priorityCounts[f.priority]++
  }
  return report
}

if (isMainEntry(import.meta.url)) {
  const started = Date.now(), args = process.argv.slice(2)
  const USAGE = '用法: node plugin-audit.mjs <plugin-dir> [--guide <guide-root> <local-ver> <target-ver>] [--compact] [--peer-patch]'
  if (args.includes('--help') || args.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const unknown = findUnknownFlag(args, ['--guide', '--peer-patch', '--compact'])
  if (unknown) usageError(USAGE, `未知参数「${unknown}」`)
  const gIdx = args.indexOf('--guide'), peerPatchFlag = args.includes('--peer-patch'), compactFlag = args.includes('--compact')
  const pos = (l) => l.filter((a) => !a.startsWith('--'))
  const targetDir = gIdx === -1 ? pos(args)[0] || null : pos(args.slice(0, gIdx))[0] || pos(args.slice(gIdx + 4))[0] || null

  let scanResult = null
  if (gIdx !== -1) {
    const guideRoot = args[gIdx + 1]
    if (!guideRoot || !fs.existsSync(guideRoot)) usageError(USAGE, `--guide 的指南目录不存在: ${guideRoot ?? '(缺参)'}`)
    scanResult = scanPluginFromGuideRoot(targetDir, guideRoot, { localVersion: args[gIdx + 2] || null, targetVersion: args[gIdx + 3] || null })
  }
  let report
  try { report = auditPlugin(targetDir || process.cwd(), { scanResult }) }
  catch (err) { process.stderr.write(`执行异常: ${err.message}\n`); process.exit(1) }

  const at = report.plugin.lastIndexOf('@')
  writeRunLog({
    kind: RUN_KIND.AUDIT, time: new Date().toISOString(), durationMs: Date.now() - started,
    plugin: { name: report.plugin.slice(0, at), version: report.plugin.slice(at + 1), dir: path.resolve(targetDir || process.cwd()) },
    ...toolStamp(), host: { version: findGlobalDsh()?.version ?? null },
    audit: { overallScore: report.overallScore, scores: report.scores, priorityCounts: report.priorityCounts, scannedFiles: report.scannedFiles, targetForm: report.targetForm, ...(report.unreadablePatch ? { unreadablePatch: report.unreadablePatch } : {}) },
    scan: scanResult ? { findingCount: scanResult.findingCount ?? scanResult.findings?.length ?? 0, bySeverity: scanResult.bySeverity ?? null } : null,
    blockers: report.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1').map((f) => ({ priority: f.priority, dimension: f.dimension, severity: f.severity, file: f.file, title: f.title })),
  })

  if (compactFlag) {
    if (peerPatchFlag) {
      process.stderr.write(report.peerPatch.length ? `\npeer 修补:\n${report.peerPatch.map((p) => `  ${p.package}: "${p.from}" → "${p.to}"`).join('\n')}\n` : '\npeer 修补: 无需改动\n')
    }
    printJson({
      plugin: report.plugin, overallScore: report.overallScore, scores: report.scores, priorityCounts: report.priorityCounts,
      ...(report.unreadablePatch ? { unreadablePatch: report.unreadablePatch } : {}),
      blockers: report.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1').map(({ priority, dimension, file, title, detail }) => ({ priority, dimension, file, title, detail })),
      peerPatch: report.peerPatch?.length ? report.peerPatch : undefined,
      compatPatch: report.compatPatch?.length ? report.compatPatch : undefined,
    })
    process.exit(0)
  }
  printJson(report)
  process.stderr.write(`\n插件: ${report.plugin}（扫 ${report.scannedFiles} 个文件）| 总分: ${report.overallScore}/100 | 发现: ${report.findings.length} 项${report.unreadablePatch ? ` | ⚠ ${report.unreadablePatch.file} 读不到（${report.unreadablePatch.error}），!!js 检查未核查——分数不含这一路` : ''}\n`)
}
