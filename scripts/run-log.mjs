#!/usr/bin/env node
// run-log.mjs —— 运行日志查看（list/show）、脱敏导出（sanitize）与宿主日志交叉核对（doctor）。
import fs from 'node:fs'
import { STAGE_STATUS, SMOKE_STATUS, CORRELATE_VERDICT } from './lib/run-states.mjs'
import { listRuns, resolveRunFile, sanitizeRun, sanitizeText, getLogRoot, RUN_KIND, runKindOf } from './lib/runlog.mjs'
import { checkPrBaseline } from './lib/pr-gate.mjs'
import { diagnoseLogs, DEFAULT_LOGS_DIR, dropStaleLogRuns } from './log-doctor.mjs'
import { findGlobalDsh } from './lib/host-discovery.mjs'
import { probeDesktopApp } from './lib/desktop-app.mjs'
import { printJson } from './lib/scanner.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'

const ADVICE = {
  [CORRELATE_VERDICT.HOST_LOG_UNKNOWN]: '宿主日志读不到或一份都没有，无从核对——不能当「状态一致」；先确认宿主跑过、日志目录可读，再重跑',
  [CORRELATE_VERDICT.HOST_LOG_CLEAN]: '宿主日志无该插件的失败记录——状态一致，无事可做',
  [CORRELATE_VERDICT.HOST_LOG_CLEAN_SCAN_UNKNOWN]: '宿主日志无该插件的失败记录，但最近一次 run 没跑扫描（看 scan.reason）——代码侧未核查，不算一致',
  [CORRELATE_VERDICT.HOST_LOG_STALE]: '宿主日志的失败记录早于最近一次干净扫描——属历史遗留日志，重启宿主后如无新错即可忽略',
  [CORRELATE_VERDICT.LOG_HIT_SCAN_CLEAN]: '宿主日志报了它、但最近一次 run 的扫描干净——嫌疑在装载/挂载/环境侧（env-doctor 看 activation 双半），不在代码踩雷',
  [CORRELATE_VERDICT.LOG_HIT_SCAN_HIT]: '宿主日志与最近一次 run 都有问题——先按 run 的命中清代码，再回来看宿主日志是否消停',
}

export function correlateRuns({ limit = 20, logsDir = DEFAULT_LOGS_DIR, allHistory = false, hostVersion = undefined, desktopHostVersion = undefined } = {}) {
  // 按插件取各自最近一次全量 run（最多 limit 个不同插件），避免同一插件连跑多次把其它插件顶出交叉核对视野。
  const allRuns = listRuns(0, { kinds: [RUN_KIND.RUN] }), latestByPlugin = new Map()
  for (const r of allRuns) {
    if (!r.plugin || latestByPlugin.has(r.plugin)) continue
    latestByPlugin.set(r.plugin, r)
    if (limit > 0 && latestByPlugin.size >= limit) break
  }
  const runs = [...latestByPlugin.values()]
  const diag = diagnoseLogs({ logsDir, limit: 20, pattern: null })
  const useDefaultLogs = logsDir === DEFAULT_LOGS_DIR
  const curHostVer = hostVersion !== undefined ? hostVersion : (useDefaultLogs ? (findGlobalDsh()?.version ?? null) : null)
  const curDesktopVer = desktopHostVersion !== undefined ? desktopHostVersion : (useDefaultLogs ? (probeDesktopApp()?.hostVersion ?? null) : null)
  const filtered = allHistory ? { kept: diag.runs, stale: [], unverified: 0 } : dropStaleLogRuns(diag.runs, { hostVersion: curHostVer, desktopHostVersion: curDesktopVer })
  const activeRuns = filtered.kept
  const plugins = [...latestByPlugin.entries()].map(([name, run]) => {
    const runMs = run.time ? Date.parse(run.time) : NaN, hits = []
    for (const lr of activeRuns) {
      for (const fp of lr.failedPlugins || []) if (fp.plugin === name || fp.package === name) hits.push({ log: lr.file, mtimeMs: lr.mtimeMs ?? 0, what: 'failed-plugin', detail: fp.error || fp.plugin })
      for (const w of lr.waitingForServices || []) if (w.plugin === name) hits.push({ log: lr.file, mtimeMs: lr.mtimeMs ?? 0, what: 'waiting-services', detail: w.missing })
      for (const ie of lr.inactiveEntries || []) if (ie.package === name || ie.id === name) hits.push({ log: lr.file, mtimeMs: lr.mtimeMs ?? 0, what: 'inactive-entry', detail: ie.error || ie.id })
      for (const sb of lr.skippedBundles || []) if (sb.package === name || sb.bundle === name) hits.push({ log: lr.file, mtimeMs: lr.mtimeMs ?? 0, what: 'skipped-bundle', detail: sb.error || sb.bundle })
      for (const em of lr.errorMessages || []) { const t = em.args.join(' '); if (t.includes(name)) hits.push({ log: lr.file, mtimeMs: lr.mtimeMs ?? 0, what: 'error-message', detail: t.slice(0, 200) }) }
    }
    const clean = run.phases?.scan === STAGE_STATUS.OK && !(run.criticalOrHigh > 0)
    const unknown = run.phases?.scan !== STAGE_STATUS.OK
    const stale = hits.length > 0 && Number.isFinite(runMs) && hits.every((h) => h.mtimeMs > 0 && h.mtimeMs < runMs)
    const hostLogUnavailable = Boolean(diag.dirError) || Boolean(diag.crashDirError) || !diag.available
    const verdict = hostLogUnavailable ? CORRELATE_VERDICT.HOST_LOG_UNKNOWN
      : !hits.length ? (unknown ? CORRELATE_VERDICT.HOST_LOG_CLEAN_SCAN_UNKNOWN : CORRELATE_VERDICT.HOST_LOG_CLEAN)
      : clean ? (stale ? CORRELATE_VERDICT.HOST_LOG_STALE : CORRELATE_VERDICT.LOG_HIT_SCAN_CLEAN) : CORRELATE_VERDICT.LOG_HIT_SCAN_HIT
    return {
      plugin: name,
      latestRun: { time: run.time ?? null, toolVersion: run.toolVersion ?? null, phases: run.phases ?? null, findings: run.findings ?? null, criticalOrHigh: run.criticalOrHigh ?? null, auditScore: run.auditScore ?? null },
      hostLogHits: hits, verdict, advice: ADVICE[verdict],
    }
  })
  return {
    logsDir, runsConsidered: runs.length, plugins,
    host: {
      verdict: diag.verdict, signalSummary: diag.signalSummary, available: diag.available, scanned: diag.scanned, truncated: diag.truncated,
      dirError: diag.dirError, crashDirError: diag.crashDirError ?? null,
      ...(filtered.stale.length ? { droppedStaleLogs: filtered.stale.length, droppedStaleEntries: filtered.stale.reduce((s, r) => s + r.entries, 0) } : {}),
    },
  }
}

export function printDoctorText(report) {
  process.stderr.write(`\n交叉核对: ${report.runsConsidered} 次运行 × ${report.logsDir}\n`)
  process.stderr.write(`宿主日志总判: ${report.host.verdict}${report.host.droppedStaleLogs ? `（已过滤 ${report.host.droppedStaleLogs} 份旧启动/旧宿主日志的 ${report.host.droppedStaleEntries} 条历史记录）` : ''}\n`)
  for (const p of report.plugins) {
    process.stderr.write(`\n${p.plugin}（最近运行 ${p.latestRun.time ?? '?'}）\n`)
    const ph = p.latestRun.phases
    process.stderr.write(`  代码侧: ${ph ? `scan=${ph.scan ?? '?'} smoke=${ph.smoke ?? '?'} typecheck=${ph.typecheck ?? '?'}` : '?'}，命中 ${p.latestRun.findings ?? '?'}，体检 ${p.latestRun.auditScore ?? '?'}\n`)
    process.stderr.write(`  宿主侧: ${p.hostLogHits.length === 0 ? '无失败记录' : p.hostLogHits.map((h) => `${h.log} ${h.what}`).join('；')}\n`)
    process.stderr.write(`  判定: ${p.verdict}——${p.advice}\n`)
    for (const h of p.hostLogHits.slice(0, 3)) process.stderr.write(`    ${h.log} [${h.what}] ${h.detail}\n`)
  }
  process.stderr.write('\n边界: 交叉核对只对齐两边的文本记录，不替人拍板；宿主日志无记录不等于装载正常（可能没轮到它启动）。\n')
}

export function formatPrDraft(runData, { baseline = null } = {}) {
  const plugin = `${runData?.plugin?.name || 'unknown'} v${runData?.plugin?.version || '?'}`, host = runData?.host?.version || 'unknown'
  const win = runData?.window ? `${runData.window.local || '?'} → ${runData.window.target || '?'}` : '?'
  const docGaps = runData?.scan?.docGapSymbols || []
  const blockers = (runData?.scan?.findings || []).filter((f) => ['critical', 'high'].includes(String(f.severity || '').toLowerCase()))
  const peers = runData?.audit?.peerPatch || [], compats = runData?.audit?.compatPatch || []
  const phases = runData?.phases || {
    scan: runData?.scan?.skipped ? 'skipped' : runData?.scan ? 'ok' : null,
    smoke: runData?.smoke?.skipped ? 'skipped' : runData?.smoke?.success === true ? 'ok' : runData?.smoke?.success === false ? 'fail' : null,
    typecheck: runData?.typecheck?.status ?? (runData?.typecheck?.skipped ? 'skipped' : null),
  }
  const lines = [
    ...(baseline && !baseline.ready ? ['> [!CAUTION]', `> **PR 基线未就绪（${baseline.status}）**：${baseline.reason}${baseline.action ? `（建议先执行 \`${baseline.action}\`）` : ''}`, ''] : []),
    `## DSH 适配反馈：${plugin} × ${host}`, '',
    `- **适配窗口**：\`${win}\``, `- **工具版本**：\`plugin-fast-adapt v${runData?.tool?.version || '?'}\``, `- **体检得分**：\`${runData?.audit?.overallScore ?? '?'}/100\``,
    ...(baseline?.ready ? [`- **PR 基线**：\`${baseline.status}\`（\`${baseline.localHead?.slice(0, 7) || '?'}\`）`] : []),
    '', '### 验证证据（Minimal 兼容闭环）', '', '| 核验项 | 结果 |', '| --- | --- |',
    `| 代码扫描 (\`code-scan\`) | \`${phases.scan ?? '?'}\`（Critical/High 命中: \`${blockers.length}\`） |`,
    `| 内存冒烟 (\`quick-smoke\`) | \`${phases.smoke ?? '?'}\` |`,
    `| 类型检查 (\`typecheck\`) | \`${phases.typecheck ?? '?'}\` |`,
    `| 架构体检 (\`plugin-audit\`) | \`${runData?.audit?.overallScore ?? '?'}/100\` |`, '',
  ]
  if (docGaps.length) lines.push('### 上游文档缺口（doc-gap，包面差分补报）', ...docGaps.map((s) => `- \`${s}\``), '')
  if (blockers.length) lines.push('### 代码破坏性命中（Critical / High）', ...blockers.slice(0, 10).map((b) => `- [${b.severity}] \`${b.symbol || b.file || '?'}\`: ${b.message || b.detail || ''}`), '')
  if (peers.length || compats.length) {
    lines.push('### 建议修补（package.json）', ...peers.map((p) => `- \`peerDependencies.${p.package}\`: \`${p.from}\` → \`${p.to}\``), ...compats.map((c) => `- \`${c.field}\`: \`${c.from ?? 'null'}\` → \`${c.to}\``), '')
  }
  if (baseline?.diffStat) {
    const safeHost = String(host).replace(/[^a-zA-Z0-9._-]/g, '-')
    lines.push('### 本地适配改动摘要（git diff --stat）', '```', baseline.diffStat, '```', '', '### Minimal PR 提交指引（请保持仅含兼容修复，不夹带无关重构）', '```sh', `git checkout -b fix/dsh-${safeHost}-compat`, 'git status -s', `git commit -am "fix: adapt to @deepseek-ai/dsh ${host}"`, '```', '')
  }
  if (!docGaps.length && !blockers.length && !peers.length && !compats.length && !baseline?.diffStat) lines.push('本轮运行未发现 doc-gap、阻断命中或待修补声明。', '')
  return sanitizeText(lines.join('\n'))
}

const KIND_TAG = { [RUN_KIND.AUDIT]: '[体检]', [RUN_KIND.SMOKE]: '[冒烟]', [RUN_KIND.DOCTOR]: '[环境]', [RUN_KIND.FLEET]: '[巡检]' }

export function describeRunKind(run) {
  const kind = runKindOf(run)
  if (kind === RUN_KIND.RUN) return { tag: '', detail: '', showPhases: true }
  const pc = run.priorityCounts
  const detail = kind === RUN_KIND.AUDIT ? `得分=${run.auditScore ?? '?'} P0=${pc?.P0 ?? '?'} P1=${pc?.P1 ?? '?'}`
    : kind === RUN_KIND.SMOKE ? `冒烟=${run.phases?.smoke === SMOKE_STATUS.OK ? '通过' : run.phases?.smoke || '?'}`
    : kind === RUN_KIND.DOCTOR ? `幽灵宿主=${run.doctor?.ghostHost ?? '?'} 覆盖层=${run.doctor?.overlayFindings ?? '?'} 假绿=${run.doctor?.falseGreen ?? '?'} 就绪=${run.doctor?.activation ?? '?'}`
    : run.fleet ? (() => { const u = run.fleet.unaudited ?? run.fleet.unauded ?? 0; return `共 ${run.fleet.total} 个：健康 ${run.fleet.healthy} / 需优化 ${run.fleet.warning} / 高危 ${run.fleet.broken}${u ? ` / 未体检 ${u}` : ''}` })() : '?'
  return { tag: KIND_TAG[kind] ?? `[${kind}]`, detail, showPhases: Boolean(run.phases?.scan) }
}

if (isMainEntry(import.meta.url)) {
  const args = process.argv.slice(2), cmd = args[0]
  const USAGE = '用法: run-log.mjs list|show|sanitize|doctor [--latest] [--limit N] [--out 文件] [--pr-draft] [--offline] [--force] [--logs 目录] [--all-history]'
  const unknown = findUnknownFlag(args, ['--latest', '--limit', '--out', '--pr-draft', '--offline', '--force', '--logs', '--all-history', '--help', '-h'])
  if (unknown) usageError(USAGE, `未知参数「${unknown}」`, 1)
  if (cmd === '--help' || cmd === '-h' || !cmd) usageError(USAGE, null, cmd ? 0 : 1)

  const resolveTarget = (u) => {
    const id = args.includes('--latest') ? (listRuns(1, { kinds: [RUN_KIND.RUN] })[0]?.file ?? null) : (args.find((a) => !a.startsWith('--') && a !== cmd) ?? null)
    const file = id && resolveRunFile(id)
    if (file) return file
    process.stderr.write(args.includes('--latest') ? `台账里没有全量运行记录（${getLogRoot()}）\n` : `${u}\n`)
    process.exit(1)
  }

  if (cmd === 'list') {
    const lim = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) || 20 : 20
    const runs = listRuns(lim)
    if (!runs.length) { process.stdout.write(`暂无运行日志（${getLogRoot()}）\n`); process.exit(0) }
    let sawOther = false
    for (const run of runs) {
      const { tag, detail, showPhases } = describeRunKind(run)
      sawOther ||= tag !== ''
      const ph = showPhases && run.phases ? `scan=${run.phases.scan ?? '?'} smoke=${run.phases.smoke ?? '?'} typecheck=${run.phases.typecheck ?? '?'}${run.phases.realSmoke ? ` real=${run.phases.realSmoke}` : ''}` : ''
      const line = [run.time, `tool=${run.toolVersion ?? '?'}${run.toolDirty ? '*' : ''}${run.toolCommit ? `@${run.toolCommit}` : ''}`, run.plugin ? `${run.plugin}@${run.pluginVersion ?? '?'}` : '（不针对具体插件）', `host=${run.hostVersion ?? '?'}`, tag ? detail : `命中=${run.findings ?? '?'}${run.criticalOrHigh ? `(c/h ${run.criticalOrHigh})` : ''}`, tag ? '' : `体检=${run.auditScore ?? '?'}`, ph, `${run.durationMs ?? '?'}ms`].filter(Boolean)
      process.stdout.write(`${tag ? `${tag} ` : ''}${line.join('  ')}\n    ${run.file}\n`)
    }
    if (sawOther) process.stdout.write('\n[体检]/[冒烟]/[环境]/[巡检] 不含完整代码扫描，不参与 run.mjs 的账本直通与 doctor 交叉核对。\n')
    process.exit(0)
  }
  if (cmd === 'show') { process.stdout.write(fs.readFileSync(resolveTarget(USAGE), 'utf8')); process.exit(0) }
  if (cmd === 'sanitize') {
    const file = resolveTarget(USAGE), prDraft = args.includes('--pr-draft')
    let baseline = null, out = ''
    if (prDraft) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (runKindOf(data) !== RUN_KIND.RUN) { process.stderr.write(`这条记录是「${runKindOf(data)}」不是全量运行，生成不了 PR 草稿。\n`); process.exit(1) }
      if (data?.plugin?.dir) baseline = checkPrBaseline(data.plugin.dir, { offline: args.includes('--offline'), allowDirtyOnHead: true })
      out = formatPrDraft(data, { baseline })
    } else out = sanitizeRun(file)
    const outAt = args.indexOf('--out')
    if (outAt !== -1 && args[outAt + 1]) { fs.writeFileSync(args[outAt + 1], out); process.stderr.write(`脱敏完成 → ${args[outAt + 1]}\n`) }
    else process.stdout.write(out)
    if (prDraft && baseline && !baseline.ready && !args.includes('--force')) { process.stderr.write(`\n[PR 守卫拦截] ${baseline.status}: ${baseline.reason}\n`); process.exit(2) }
    process.exit(0)
  }
  if (cmd === 'doctor') {
    const logsAt = args.indexOf('--logs'), limAt = args.indexOf('--limit')
    const report = correlateRuns({
      logsDir: logsAt !== -1 && args[logsAt + 1] ? args[logsAt + 1] : DEFAULT_LOGS_DIR,
      limit: limAt !== -1 ? Number(args[limAt + 1]) || 20 : 20,
      allHistory: args.includes('--all-history'),
    })
    if (!report.plugins.length) { process.stderr.write(`暂无可核对的全量运行记录（${getLogRoot()}）\n`); process.exit(0) }
    printJson(report)
    printDoctorText(report)
    process.exit(0)
  }
  usageError(USAGE, null, 1)
}
