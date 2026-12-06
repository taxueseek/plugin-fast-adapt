#!/usr/bin/env node
// write-gate.mjs —— 造完即验：硬门禁（entry/smoke/critical）+ 软指标透传。
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { runQuickSmoke } from './quick-smoke.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { auditPlugin } from './plugin-audit.mjs'
import { scanPluginFromGuideRoot } from './code-scan.mjs'
import { syncGuides } from './guide-sync.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { usageError } from './lib/usage.mjs'

export async function runWriteGate(pluginDir, { guideRoot = null, localVersion = null, targetVersion = null, skipSmoke = false, detectEnv = probeEnvironment } = {}) {
  const root = path.resolve(pluginDir), hardGates = [], discretion = [], skipped = []
  const env = detectEnv(root), activation = env.activation, harnessVersion = env.globalDsh?.version || null

  hardGates.push({ gate: 'entry', pass: Boolean(activation?.checked && activation.entry.ready), detail: activation?.checked ? `main=${activation.entry.file} ${activation.entry.ready ? '存在' : '不存在'}` : (activation?.reason || '未检查') })

  if (skipSmoke) skipped.push({ step: 'smoke', reason: '--skip-smoke' })
  else {
    const smoke = await runQuickSmoke(root)
    hardGates.push({ gate: 'smoke', pass: smoke.success === true, detail: smoke.success ? `${smoke.durationMs}ms，注册工具 ${smoke.registeredToolsCount} 个` : `${smoke.stage}: ${smoke.error}` })
    if (smoke.mockFallbacks?.length) discretion.push({ item: 'mock-fallbacks', note: '人工裁量：插件摸到 Mock 未提供的宿主面', data: smoke.mockFallbacks })
  }

  let scanResult = null, resolvedGuide = guideRoot, scanPair = { localVersion, targetVersion }
  if (!resolvedGuide && harnessVersion) {
    const synced = syncGuides(harnessVersion, { localClone: null })
    if (synced.root) { resolvedGuide = synced.root; scanPair = { localVersion: null, targetVersion: harnessVersion } }
  }
  if (resolvedGuide) {
    scanResult = scanPluginFromGuideRoot(root, resolvedGuide, scanPair)
    const sev = Object.fromEntries(scanResult.bySeverity)
    hardGates.push({ gate: 'code-scan-critical', pass: (sev.critical || 0) === 0, detail: `指南 ${scanResult.guidesConsidered} 条，命中 critical ${sev.critical || 0} / high ${sev.high || 0} / medium ${sev.medium || 0}` })
    if ((sev.high || 0) + (sev.medium || 0) > 0) discretion.push({ item: 'scan-high-medium', note: '人工裁量：逐条核对 evidence 再定', data: scanResult.findingsByGuide })
  } else skipped.push({ step: 'code-scan', reason: `未提供 --guide 且指南缓存里没有本机宿主 dsh-v${harnessVersion || '?'} 的指南；跑 guide-sync --clone 后重跑可补` })

  const audit = auditPlugin(root, scanResult ? { scanResult } : {})
  discretion.push({ item: 'audit-scores', note: '人工裁量：五维分数与清单照抄自 plugin-audit，不设及格线', data: { scores: audit.scores, findings: audit.findings } })
  if (activation?.checked && (!activation.perProfile?.length || activation.perProfile.every((p) => !p.registered))) discretion.push({ item: 'not-installed', note: '事实：本机 profiles 均未提及本插件（还没装，不是缺陷）', data: null })
  if (activation?.pendingRisks?.length) discretion.push({ item: 'pending-risks', note: '人工裁量：强注入服务无提供方特征', data: activation.pendingRisks })

  return {
    plugin: root, harnessVersion, guideRoot: resolvedGuide,
    verdict: hardGates.every((g) => g.pass) ? 'pass' : 'fail',
    hardGates, discretion, skipped,
    caveat: '硬门禁仅三条（entry/smoke/critical），pass 不等于插件合格；软指标在 discretion 区待人工裁量',
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/write-gate.mjs <插件目录> [--guide <guide-root> [本机版本 目标版本]] [--skip-smoke]'
  const argv = process.argv.slice(2), pos = [], flags = {}
  if (argv.includes('--help') || argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--guide') {
      flags.guide = argv[++i]
      flags.localVersion = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : null
      flags.targetVersion = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : null
    } else if (a === '--skip-smoke') flags.skipSmoke = true
    else if (a.startsWith('--')) usageError(USAGE, `未知参数「${a}」，支持 --guide/--skip-smoke`)
    else pos.push(a)
  }
  if (!pos.length) usageError(USAGE, '缺 <插件目录>')
  runWriteGate(pos[0], { guideRoot: flags.guide || null, localVersion: flags.localVersion || null, targetVersion: flags.targetVersion || null, skipSmoke: flags.skipSmoke === true })
    .then((r) => { printJson(r); process.stderr.write(`\n[出生证] ${r.plugin} → ${r.verdict}\n`); process.exit(r.verdict === 'pass' ? 0 : 1) })
    .catch((err) => { process.stderr.write(`失败: ${err.stack || err.message}\n`); process.exit(1) })
}
