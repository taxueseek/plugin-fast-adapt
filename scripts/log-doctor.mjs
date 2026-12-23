#!/usr/bin/env node
// log-doctor.mjs —— 解析 ~/.dsh/logs/ 宿主故障日志与桌面 APP 崩溃报告。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { DEFAULT_CRASH_DIR, CRASH_REPORT_NAME, listCrashReports, readCrashDir, parseCrashReport } from './lib/desktop-app.mjs'
import { LOG_DOCTOR_VERDICT } from './lib/run-states.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { parseCliFlags } from './lib/usage.mjs'

export const DEFAULT_LOGS_DIR = path.join(os.homedir(), '.dsh', 'logs')
// 宿主日志命名白名单：排除 maintain-*.log / env-sweeper-*.log 等插件自写日志挤占默认 --limit 5 扫描窗口。
export const HOST_LOG_NAME_RE = /^(?:startup-|dsh-)/i

const SIGNALS = [
  { id: 'port-in-use', re: /EADDRINUSE/, action: '端口被旧宿主进程占用：lsof -nP -iTCP:<port> -sTCP:LISTEN 找到 PID 后结束它，或换端口重启。' },
  { id: 'undeclared-inject', re: /without inject|service ["']?[^"'\s]+["']? is not injected|without declaring inject/i, action: '插件访问了未声明 inject 的宿主服务：在该插件入口补 inject 声明，或改用 ctx.get("<服务>") 弱依赖降级。' },
  { id: 'inactive-required-service', re: /cannot get required service .* in inactive context/, action: '强注入的服务在宿主里没有提供方：确认宿主版本确实提供该服务，或改弱依赖。' },
  { id: 'package-subpath-not-exported', re: /ERR_PACKAGE_PATH_NOT_EXPORTED/, action: '插件导入了宿主包未在 exports 公开的子路径（如 ./internal）：先核对上游是否已发新版适配，未发则按官方迁移指南替换公开入口并回传 PR。' },
  { id: 'module-not-found', re: /ERR_MODULE_NOT_FOUND/, action: '插件或共享农场找不到目标模块：跑 env-doctor 查 sharedFarmFindings 悬空软链与 overlayFindings，或核对包是否已从宿主移除。' },
  { id: 'patch-entry-not-found', re: /patch: entry .* not found/, action: 'cordis.patch.yml 挂了不存在的插件条目：从 patch 层移除或修正包名/挂载 id。' },
  { id: 'incompatible-bundle', re: /skipping profile bundle ["'][^"']+["']:\s*Error:\s*Plugin\s+\S+\s+is incompatible with dsh/i, action: '插件 peerDependencies / 准入声明与当前 DSH 宿主版本不兼容，宿主启动时直接跳过未加载：更新插件兼容声明，或在确认风险后执行 dsh plugin allow-version 临时豁免。' },
  { id: 'entry-not-activate', re: /entry did not activate|entries did not activate/, action: '有可选条目未激活：看 inactiveEntries 里每条的错误原文定位插件；客户端半卡 loading 时再核 dsh.client.inject 名册与产物。' },
  { id: 'resource-locked', re: /already owned by process|already locked|EBUSY|lock(?:ed)? by (?:another )?process/i, action: '多个宿主进程在抢同一份资源（web 与桌面 APP 同时开最常见）：ps 看占用进程是否还活着，只留一个宿主，或把该插件在其中一个 profile 禁用。不是插件代码缺陷。' },
  { id: 'hmr-disposed', re: /HMR is disposed/, action: '热重载上下文已销毁：重启宿主进程即可，不是插件缺陷。' },
  { id: 'config-reload-failed', re: /config reload .* failed/, action: '配置重载失败：检查对应 cordis.yml 的语法与引用路径。' },
  { id: 'startup-error', re: /StartupError/, action: '宿主启动失败：看本条的 failedPlugins / waitingForServices 段。' },
  { id: 'missing-entry-artifact', re: /client bundles not found|entry_resolution/, action: '插件产物缺失：先构建（pnpm run build）再挂载。' },
]

/**
 * 读日志目录：区分「读不到」与「读到但为空」。
 * 旧实现 catch 掉异常直接返回空数组，于是「目录不存在 / 无权限」与「目录里没有日志」
 * 长得一模一样，诊断结论一律给 clean——把没读到当成没有，是本仓反复出现的同一根因
 * （seams 扫到 300 个文件就报 absent、fleet 目录解析不到硬造 100 分）。
 */
export function readLogDir(logsDir) {
  try { return { entries: fs.readdirSync(logsDir, { withFileTypes: true }), error: null } }
  catch (err) { return { entries: [], error: err?.code || String(err?.message || err) } }
}

function collectLogFiles(logsDir, pattern, { allLogs = false } = {}) {
  const { entries, error } = readLogDir(logsDir)
  const pat = pattern ? new RegExp(pattern) : null
  let skippedNonHost = 0
  const files = entries
    .filter((e) => {
      if (!e.isFile() || !e.name.endsWith('.log') || CRASH_REPORT_NAME.test(e.name)) return false
      if (pat) return pat.test(e.name)
      if (!allLogs && !HOST_LOG_NAME_RE.test(e.name)) { skippedNonHost++; return false }
      return true
    })
    .map((e) => {
      const full = path.join(logsDir, e.name)
      let st = null
      try { st = fs.statSync(full) } catch {}
      return { file: e.name, path: full, mtimeMs: st?.mtimeMs ?? 0, size: st?.size ?? 0 }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { files, error, skippedNonHost }
}

export function listLogFiles(logsDir = DEFAULT_LOGS_DIR, { limit = 10, pattern = null, allLogs = false } = {}) {
  const { files } = collectLogFiles(logsDir, pattern, { allLogs })
  return limit ? files.slice(0, limit) : files
}

const normalizePnpmPath = (s) => String(s || '').replace(/\/node_modules\/\.pnpm\/[^/\s]+\/node_modules\//g, '/node_modules/')

export function sliceLatestBoot(text) {
  const lines = String(text || '').split(/\r?\n/)
  const boots = []
  for (let i = 0; i < lines.length; i++) {
    if (/^dsh web:\s*https?:\/\//.test(lines[i])) boots.push(i)
  }
  if (boots.length < 2) return { text: String(text || ''), bootCount: boots.length, scope: 'full' }
  return { text: lines.slice(boots[boots.length - 2] + 1).join('\n'), bootCount: boots.length, scope: 'latest-boot' }
}

export function parseSkippedBundles(text) {
  const byKey = new Map()
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/dsh:\s*skipping profile bundle\s+["']([^"']+)["']:\s*(.+)$/)
    if (!m) continue
    const bundle = m[1].trim()
    const rawError = m[2].trim()
    const compat = rawError.match(/Plugin\s+(@?[^@\s]+)@([^\s:]+)\s+is incompatible with dsh\s+([^\s:]+)(?::\s*requirements\s+(\{.*?\}))?/i)
    const pkg = compat ? compat[1] : bundle
    const version = compat ? compat[2] : null
    const hostVersion = compat ? compat[3] : null
    const requirements = compat?.[4] || null
    const key = `${bundle}\0${pkg}\0${version || ''}\0${hostVersion || ''}`
    const prev = byKey.get(key)
    if (prev) prev.count = (prev.count || 1) + 1
    else byKey.set(key, {
      bundle,
      package: pkg,
      version,
      hostVersion,
      requirements,
      error: compat ? `Plugin ${pkg}@${version} is incompatible with dsh ${hostVersion}${requirements ? `: requirements ${requirements}` : ''}` : rawError.slice(0, 240),
      count: 1,
    })
  }
  return [...byKey.values()]
}

export function parseInactiveEntries(text) {
  const byKey = new Map(), lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i].match(/:\s*warning:\s*(\d+)\s+entr(?:y|ies) did not activate/)
    if (!head) continue
    for (let j = i + 1, taken = 0, want = Number(head[1]); j < lines.length && taken < want; j++) {
      if (/^\s+at\s/.test(lines[j])) continue
      const m = lines[j].match(/^(\S+) \(([^)]+)\): (.*)$/)
      if (!m) break
      const err = m[3].trim()
      const entry = { id: m[1], package: m[2], error: err }
      const key = `${entry.id}\0${entry.package}\0${normalizePnpmPath(err)}`
      const prev = byKey.get(key)
      if (prev) prev.count = (prev.count || 1) + 1
      else byKey.set(key, entry)
      taken++
    }
  }
  return [...byKey.values()]
}

function parseErrorBlock(text) {
  const start = text.search(/^\s{2}error:\s*/m)
  if (start === -1) return null
  const out = []
  for (const line of text.slice(start).replace(/^\s{2}error:\s*/, '').split('\n')) {
    if (/^\s*(?:\[stack\]:|\[message\]:|at async .* \{\s*$)/.test(line)) break
    out.push(line)
  }
  return out.join('\n').replace(/\s+$/, '')
}

function parseFailedPlugins(errorBlock) {
  if (!errorBlock) return []
  const lines = errorBlock.split('\n'), start = lines.findIndex((l) => /Failed plugins \(\d+\):/.test(l))
  if (start === -1) return []
  const out = []
  let cur = null
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/Plugins waiting for services/.test(line)) break
    const err = line.match(/^\s*(?:Error:|failed to import:)\s*(.*)$/)
    if (err) { if (cur && cur.error === null) cur.error = err[1].trim() || line.trim(); continue }
    const pkg = line.match(/^\s*Package:\s*(\S+)/)
    if (pkg && cur) { cur.package = pkg[1]; continue }
    const name = !/^\s*at /.test(line) && line.match(/^\s+(\S.*?)( \(required\))?\s*$/)
    if (name) { cur = { plugin: name[1].trim(), required: Boolean(name[2]), package: null, error: null }; out.push(cur) }
  }
  return out
}

function parseWaitingForServices(errorBlock) {
  if (!errorBlock) return []
  const lines = errorBlock.split('\n'), start = lines.findIndex((l) => /Plugins waiting for services \(\d+\):/.test(l))
  if (start === -1) return []
  const out = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*(?:at |\.\.\. )/.test(line)) break
    if (/^\s*Plugin\s+Missing services\s*$/.test(line)) continue
    const m = line.match(/^\s+(\S.*?)( \(required\))?\s{2,}(.+)$/)
    if (m) out.push({ plugin: m[1].trim(), required: Boolean(m[2]), missing: m[3].trim() })
  }
  return out
}

export function parseMessages(text) {
  const messages = []
  let cur = null, depth = 0
  const net = (l) => (l.match(/\[/g) || []).length - (l.match(/\]/g) || []).length
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\[length\]: \d+/g, '').replace(/\[length\]/g, '')
    if (depth === 0) {
      const tsM = line.match(/^\s*ts:\s*(\d+),\s*$/)
      if (tsM) { cur = { ts: Number(tsM[1]), name: null, type: null, args: [] }; messages.push(cur); continue }
      if (!cur) continue
      const nameM = line.match(/^\s*name:\s*'([^']*)',?\s*$/); if (nameM) { cur.name = nameM[1]; continue }
      const typeM = line.match(/^\s*type:\s*'([^']*)',?\s*$/); if (typeM) { cur.type = typeM[1]; continue }
      const argsM = line.match(/^\s*args:\s*\[(.*)$/)
      if (argsM) {
        depth = 1 + net(argsM[1])
        const inline = argsM[1].replace(/\]\s*,?\s*$/, '').replace(/:\s*\d+\s*$/, '').trim()
        if (inline) cur.args.push(inline)
        if (depth <= 0) { depth = 0; cur = null }
        continue
      }
      if (/^\s*\},?\s*$/.test(line) && cur.name !== null) cur = null
    } else {
      depth += net(line)
      if (depth <= 0) { depth = 0; cur = null; continue }
      const t = line.trim()
      if (t && !/^:\s*\d+$/.test(t)) cur.args.push(t)
    }
  }
  return messages
}

export function parseStartupLog(text) {
  const meta = {}
  for (const m of text.matchAll(/^\s{2}(\w+):\s*'([^']*)',?\s*$/gm)) meta[m[1]] = m[2]
  const cfg = text.match(/configurationPath:\s*'([^']*)'/); if (cfg) meta.configurationPath = cfg[1]
  const errorBlock = parseErrorBlock(text), messages = parseMessages(text)
  const signals = SIGNALS.filter((s) => s.re.test(errorBlock || '') || messages.some((m) => s.re.test(m.args.join(' ')))).map(({ id, action }) => ({ id, action }))
  return {
    meta, errorSummary: errorBlock ? errorBlock.split('\n')[0].trim() : null, errorBlock,
    failedPlugins: parseFailedPlugins(errorBlock), waitingForServices: parseWaitingForServices(errorBlock), messages,
    errorMessages: messages.filter((m) => m.type === 'error').map(({ ts, name, args }) => ({ ts, name, args })),
    warnMessages: messages.filter((m) => m.type === 'warn').map(({ ts, name, args }) => ({ ts, name, args })),
    signals,
  }
}

export function diagnoseLogs({ logsDir = DEFAULT_LOGS_DIR, limit = 5, pattern = null, crashDir = DEFAULT_CRASH_DIR, allHistory = false, allLogs = false } = {}) {
  const { files: allFiles, error: dirError, skippedNonHost } = collectLogFiles(logsDir, pattern, { allLogs })
  const files = limit ? allFiles.slice(0, limit) : allFiles
  const runs = [], signalCounts = new Map(), signalLogs = new Map()
  const countSignals = (sigs, file) => { for (const s of sigs) { signalCounts.set(s.id, (signalCounts.get(s.id) || 0) + 1); (signalLogs.get(s.id) || (signalLogs.set(s.id, []), signalLogs.get(s.id))).push(file) } }
  const signalsIn = (text) => SIGNALS.filter((s) => s.re.test(text)).map(({ id, action }) => ({ id, action }))

  for (const file of files) {
    let text = ''
    try { text = fs.readFileSync(file.path, 'utf8') } catch { continue }
    const isStartup = /^startup-/.test(file.file)
    const sliced = !isStartup && !allHistory ? sliceLatestBoot(text) : { text, bootCount: 0, scope: 'full' }
    const scanText = sliced.text
    const parsed = isStartup ? parseStartupLog(scanText) : { meta: null, errorSummary: null, errorBlock: null, failedPlugins: [], waitingForServices: [], messages: [], signals: signalsIn(scanText) }
    parsed.inactiveEntries = parseInactiveEntries(scanText)
    parsed.skippedBundles = parseSkippedBundles(scanText)
    runs.push({ file: file.file, mtimeMs: file.mtimeMs, size: file.size, isStartup, scope: sliced.scope, ...(sliced.bootCount ? { bootCount: sliced.bootCount } : {}), ...parsed })
    countSignals(parsed.signals, file.file)
  }

  const crashReports = []
  const { error: crashDirError } = readCrashDir(crashDir)
  for (const r of listCrashReports(crashDir, { limit })) {
    let text = ''
    try { text = fs.readFileSync(r.path, 'utf8') } catch { continue }
    const parsed = parseCrashReport(text, r.file)
    const hb = parseStartupLog(`  error: ${parsed.hostDiagnostic ?? parsed.errorText}`)
    const signals = signalsIn([parsed.errorText, parsed.hostDiagnostic, parsed.rendererConsole].filter(Boolean).join('\n'))
    crashReports.push({ ...parsed, failedPlugins: hb.failedPlugins, waitingForServices: hb.waitingForServices, inactiveEntries: parseInactiveEntries(parsed.hostDiagnostic ?? parsed.errorText), skippedBundles: parseSkippedBundles(parsed.hostDiagnostic ?? parsed.errorText), signals })
    countSignals(signals, r.file)
  }

  const signalSummary = [...signalCounts.entries()]
    .map(([id, count]) => ({ id, count, action: SIGNALS.find((s) => s.id === id)?.action || null, logs: signalLogs.get(id) || [] }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
  const HOST_FAILURE_SIGNALS = ['port-in-use', 'undeclared-inject', 'inactive-required-service', 'incompatible-bundle', 'entry-not-activate', 'package-subpath-not-exported']
  // 有证据先按证据判；一条证据都没有时，「读不到日志」与「日志里没有东西」都算 unknown，
  // 只有真的读到日志且里面没有信号才是 clean。崩溃报告目录读不到（不是不存在）同样算 unknown。
  const verdict = (crashReports.length > 0 || signalSummary.some((r) => HOST_FAILURE_SIGNALS.includes(r.id))) ? LOG_DOCTOR_VERDICT.HOST_FAILURE
    : signalSummary.length ? LOG_DOCTOR_VERDICT.WARNINGS
    : (dirError || crashDirError || !allFiles.length) ? LOG_DOCTOR_VERDICT.UNKNOWN
    : LOG_DOCTOR_VERDICT.CLEAN
  return {
    logsDir, scanned: files.length, available: allFiles.length, skippedNonHost, truncated: allFiles.length > files.length, dirError,
    runs, crashDir, crashDirError, crashReports, signalSummary, verdict,
  }
}

/** 日志来源标签：给看板与交叉核对的「宿主日志异常」注明哪次启动、哪个宿主版本。 */
export function bootLabel(run) {
  if (!run?.isStartup) return run?.file ? `${run.file} 最近一次启动` : null
  if (!run.meta?.dshVersion) return `${run.file}（读不到宿主版本，未核对新旧）`
  return `启动于 ${run.meta.timestamp || run.file}，宿主 ${run.meta.dshVersion}`
}

/**
 * 宿主日志切片只留「当前这次启动」的证据，被丢弃的旧日志与条数如实返回（fleet 与 run-log doctor 共用唯一真源）。
 * 判据三条：① 同 profile 只留最新一份启动日志；② 宿主版本与当前不符的旧启动丢弃；③ 轮转/备份后缀日志丢弃。
 * 读不到 meta 的启动日志无法核对新旧：保留并计入 unverified，不因读不到就丢证据。
 */
export function dropStaleLogRuns(runs, { hostVersion = null, desktopHostVersion = null } = {}) {
  const profileOf = (r) => r.meta?.profile || (/^dsh-web(?:\.|$)/.test(r.file) ? 'web' : null)
  const entriesOf = (r) => (r.failedPlugins?.length || 0) + (r.inactiveEntries?.length || 0) + (r.skippedBundles?.length || 0)
  const bootAt = (r) => Date.parse(r.meta?.timestamp || '') || r.mtimeMs || 0
  const newest = new Map()
  for (const r of runs || []) {
    if (!r.isStartup) continue
    const prof = profileOf(r)
    if (prof && (!newest.has(prof) || bootAt(r) > bootAt(newest.get(prof)))) newest.set(prof, r)
  }
  const kept = [], stale = []
  let unverified = 0
  for (const r of runs || []) {
    const prof = profileOf(r)
    let reason = null
    if (!r.isStartup) {
      if (/\.log\.[^.].*$/.test(r.file)) reason = '轮转或备份日志，不是在写的活日志'
    } else if (!r.meta?.dshVersion || !prof) unverified++
    else {
      const current = prof.includes('desktop') ? desktopHostVersion : hostVersion
      if (newest.get(prof) !== r) reason = '同一 profile 已有更新的启动日志'
      else if (current && r.meta.dshVersion !== current) reason = `启动时宿主 ${r.meta.dshVersion}，当前宿主 ${current}`
    }
    if (reason) stale.push({ file: r.file, profile: prof, hostVersion: r.meta?.dshVersion ?? null, entries: entriesOf(r), reason })
    else kept.push(r)
  }
  return { kept, stale, unverified }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/log-doctor.mjs [--logs <目录>] [--limit N] [--pattern <正则>] [--crash-dir <目录>] [--all-history] [--all-logs]'
  const { flags, help } = parseCliFlags(process.argv.slice(2), { booleans: ['all-history', 'all-logs'], values: ['logs', 'limit', 'pattern', 'crash-dir'], usage: USAGE, exitCode: 2 })
  if (help) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  const report = diagnoseLogs({
    logsDir: flags.logs || DEFAULT_LOGS_DIR,
    limit: Number(flags.limit) || 5,
    pattern: flags.pattern || null,
    crashDir: flags['crash-dir'] || DEFAULT_CRASH_DIR,
    allHistory: Boolean(flags['all-history']),
    allLogs: Boolean(flags['all-logs']),
  })
  printJson(report)
  const windowNote = report.truncated ? `，宿主日志共 ${report.available} 份，只读了最近 ${report.scanned} 份` : ''
  const skipNote = report.skippedNonHost ? `，已跳过 ${report.skippedNonHost} 份非宿主日志（--all-logs 可含入）` : ''
  const errNote = report.dirError ? `，目录读不到（${report.dirError}）` : ''
  process.stderr.write(`\n日志目录: ${report.logsDir}（扫 ${report.scanned} 份${windowNote}${skipNote}${errNote}）\n结论: ${report.verdict}\n`)
  for (const run of report.runs) {
    if (!run.isStartup) continue
    const when = run.meta?.timestamp || new Date(run.mtimeMs).toISOString()
    process.stderr.write(`\n[${run.file}] ${when} 宿主 ${run.meta?.dshVersion || '?'} @ ${run.meta?.profile || '?'}\n`)
    if (run.errorSummary) process.stderr.write(`  ${run.errorSummary}\n`)
    for (const fp of run.failedPlugins) {
      process.stderr.write(`  失败插件: ${fp.plugin}${fp.required ? ' (required)' : ''}${fp.package ? ` ← ${fp.package}` : ''}\n`)
      if (fp.error) process.stderr.write(`    ${fp.error}\n`)
    }
    for (const w of run.waitingForServices) process.stderr.write(`  等待服务: ${w.plugin}${w.required ? ' (required)' : ''} → ${w.missing}\n`)
  }
  for (const run of report.runs) {
    if (!run.skippedBundles?.length) continue
    const scopeTag = run.scope === 'latest-boot' ? `（最近 1 次启动，共 ${run.bootCount} 次）` : ''
    process.stderr.write(`\n[${run.file}] 启动跳过未加载的 bundle ${run.skippedBundles.length} 个${scopeTag}\n`)
    for (const s of run.skippedBundles) {
      const repeat = s.count > 1 ? ` (×${s.count})` : ''
      process.stderr.write(`  ${s.bundle}${s.package !== s.bundle ? ` (${s.package})` : ''}${repeat}\n    ${s.error}\n`)
    }
  }
  for (const run of report.runs) {
    if (!run.inactiveEntries?.length) continue
    process.stderr.write(`\n[${run.file}] 未激活条目 ${run.inactiveEntries.length} 类\n`)
    for (const e of run.inactiveEntries) {
      const repeat = e.count > 1 ? ` (×${e.count})` : ''
      process.stderr.write(`  ${e.id} ← ${e.package}${repeat}\n    ${e.error}\n`)
    }
  }
  process.stderr.write(`\n桌面 APP 崩溃报告: ${report.crashReports.length} 份（${report.crashDir}）${report.crashDirError ? `——目录读不到（${report.crashDirError}），崩溃报告这一路没核查` : ''}\n`)
  for (const c of report.crashReports) {
    process.stderr.write(`\n[${c.file}] ${c.time ?? '?'} 来源 ${c.source ?? '?'} 阶段 ${c.phase ?? '?'}（${c.app ?? '?'}）\n`)
    process.stderr.write(`  ${(c.hostDiagnostic ?? c.errorText).split('\n')[0]}\n`)
    for (const fp of c.failedPlugins) process.stderr.write(`  失败插件: ${fp.plugin}${fp.package ? ` ← ${fp.package}` : ''}${fp.error ? `：${fp.error}` : ''}\n`)
    for (const e of c.inactiveEntries) process.stderr.write(`  未激活: ${e.id} ← ${e.package}：${e.error}\n`)
    if (c.rendererConsole) process.stderr.write(`  渲染进程报错 ${c.rendererConsole.split('\n').length} 行（见 rendererConsole）\n`)
  }
  if (report.signalSummary.length) {
    process.stderr.write('\n信号汇总（按出现次数）:\n')
    for (const s of report.signalSummary) process.stderr.write(`  ${s.count}× ${s.id}${s.action ? ` —— ${s.action}` : ''}\n`)
  }
  process.stderr.write('\n边界: 文本命中不等于定论；动作是「怎么确认/怎么修」的第一步，不替你拍板。\n')
}
