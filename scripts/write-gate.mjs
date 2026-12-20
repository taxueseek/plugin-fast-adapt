#!/usr/bin/env node
// write-gate.mjs —— 造完即验：硬门禁（entry/smoke/critical/manifest/naming/secrets）+ 软指标透传（编排走共享内核 engine）。
import path from 'node:path'
import { printJson } from './lib/scanner.mjs'
import { probeEnvironment } from './env-doctor.mjs'
import { analyzePlugin, resolveLocalGuideRoot } from './lib/engine.mjs'
import { checkPluginManifest, checkNamingProjection, checkHardcodedSecrets } from './lib/gate-rules.mjs'
import { readPackageJson } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'
import { usageError } from './lib/usage.mjs'

export async function runWriteGate(pluginDir, { guideRoot = null, localVersion = null, targetVersion = null, skipSmoke = false, includeTests = false, detectEnv = probeEnvironment } = {}) {
  const root = path.resolve(pluginDir), hardGates = [], discretion = [], skipped = []
  const env = detectEnv(root), activation = env.activation, harnessVersion = env.globalDsh?.version || null

  hardGates.push({ gate: 'entry', pass: Boolean(activation?.checked && activation.entry.ready), detail: activation?.checked ? `main=${activation.entry.file} ${activation.entry.ready ? '存在' : '不存在'}` : (activation?.reason || '未检查') })

  // 三条确定式静态门（方案 A）：清单合法性 / 命名投影对账 / 明文密钥扫描。
  // 编排前先判——静态问题（坏清单、投影漂移、明文密钥）与宿主版本无关，逃不过冒烟也逃不过这里；
  // 清单与命名对象缺席时诚实跳过并在 detail 披露，密钥门对全部可扫文件生效。
  const pkg = readPackageJson(root)
  const manifestGate = checkPluginManifest(root)
  hardGates.push({ gate: 'manifest', pass: manifestGate.pass, detail: manifestGate.detail, ...(manifestGate.hits ? { hits: manifestGate.hits } : {}) })
  const namingGate = checkNamingProjection(root, pkg)
  hardGates.push({ gate: 'naming', pass: namingGate.pass, detail: namingGate.detail, ...(namingGate.hits ? { hits: namingGate.hits } : {}), ...(namingGate.issues ? { issues: namingGate.issues } : {}) })
  const secretsGate = checkHardcodedSecrets(root, { includeTests })
  hardGates.push({ gate: 'secrets', pass: secretsGate.pass, detail: secretsGate.detail, ...(secretsGate.hits ? { hits: secretsGate.hits } : {}) })

  // 指南自动发现：本地分支快照优先，再退 tag 缓存（零网络）
  let resolvedGuide = guideRoot
  if (!resolvedGuide && harnessVersion) {
    const local = resolveLocalGuideRoot(harnessVersion)
    if (local.root) resolvedGuide = local.root
  }
  const scanTarget = targetVersion || harnessVersion
  const scanLocal = resolvedGuide ? localVersion : null

  const analysis = await analyzePlugin(root, {
    env, guideRoot: resolvedGuide, skipTypesDiff: true, offline: true, noSmoke: skipSmoke,
    windowOverride: resolvedGuide && scanTarget ? { local: scanLocal, target: scanTarget, source: 'write-gate', fallback: null } : undefined,
    scanAllGuides: Boolean(resolvedGuide && !scanTarget),
    fix: false,
  })
  const { smokeResult, scanResult, auditReport, fixPlan, stages } = analysis

  if (skipSmoke) skipped.push({ step: 'smoke', reason: '--skip-smoke' })
  else {
    const smokePass = smokeResult ? smokeResult.success === true : stages.smoke?.status !== 'error' && !stages.smoke?.error
    const detail = smokeResult
      ? (smokeResult.success ? `${smokeResult.durationMs}ms，注册工具 ${smokeResult.registeredToolsCount} 个` : `${smokeResult.stage}: ${smokeResult.error}`)
      : `${stages.smoke?.stage || 'smoke'}: ${stages.smoke?.error || '未执行'}`
    hardGates.push({ gate: 'smoke', pass: smokePass, detail })
    if (smokeResult?.mockFallbacks?.length) discretion.push({ item: 'mock-fallbacks', note: '人工裁量：插件摸到 Mock 未提供的宿主面', data: smokeResult.mockFallbacks })
  }

  if (resolvedGuide) {
    const sev = Object.fromEntries(scanResult?.bySeverity ?? [])
    hardGates.push({ gate: 'code-scan-critical', pass: (sev.critical || 0) === 0, detail: `指南 ${scanResult?.guidesConsidered ?? 0} 条，命中 critical ${sev.critical || 0} / high ${sev.high || 0} / medium ${sev.medium || 0}` })
    if ((sev.high || 0) + (sev.medium || 0) > 0) discretion.push({ item: 'scan-high-medium', note: '人工裁量：逐条核对 evidence 再定', data: scanResult.findingsByGuide })
  } else skipped.push({ step: 'code-scan', reason: `未提供 --guide 且指南缓存里没有本机宿主 dsh-v${scanTarget || '?'} 的指南；跑 guide-sync --clone 后重跑可补` })

  discretion.push({ item: 'audit-scores', note: '人工裁量：五维分数与清单照抄自 plugin-audit，不设及格线', data: { scores: auditReport?.scores ?? {}, findings: auditReport?.findings ?? [] } })
  if (fixPlan?.hasChanges) discretion.push({ item: 'fix-plan', note: '事实：存在可机械修补项（未落盘）；需要时跑 codemod --apply 或 run.mjs --fix --apply', data: { transforms: fixPlan.transforms, moves: fixPlan.moves, files: fixPlan.files } })
  if (activation?.checked && (!activation.perProfile?.length || activation.perProfile.every((p) => !p.registered))) discretion.push({ item: 'not-installed', note: '事实：本机 profiles 均未提及本插件（还没装，不是缺陷）', data: null })
  if (activation?.pendingRisks?.length) discretion.push({ item: 'pending-risks', note: '人工裁量：强注入服务无提供方特征', data: activation.pendingRisks })

  return {
    plugin: root, harnessVersion, guideRoot: resolvedGuide,
    verdict: hardGates.every((g) => g.pass) ? 'pass' : 'fail',
    hardGates, discretion, skipped,
    caveat: '硬门禁六条（entry/smoke/critical/manifest/naming/secrets），pass 不等于插件合格；软指标在 discretion 区待人工裁量',
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/write-gate.mjs <插件目录> [--guide <guide-root> [本机版本 目标版本]] [--skip-smoke] [--include-tests]'
  const argv = process.argv.slice(2), pos = [], flags = {}
  if (argv.includes('--help') || argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--guide') {
      flags.guide = argv[++i]
      flags.localVersion = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : null
      flags.targetVersion = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : null
    } else if (a === '--skip-smoke') flags.skipSmoke = true
    else if (a === '--include-tests') flags.includeTests = true
    else if (a.startsWith('--')) usageError(USAGE, `未知参数「${a}」，支持 --guide/--skip-smoke/--include-tests`)
    else pos.push(a)
  }
  if (!pos.length) usageError(USAGE, '缺 <插件目录>')
  runWriteGate(pos[0], { guideRoot: flags.guide || null, localVersion: flags.localVersion || null, targetVersion: flags.targetVersion || null, skipSmoke: flags.skipSmoke === true, includeTests: flags.includeTests === true })
    .then((r) => { printJson(r); process.stderr.write(`\n[出生证] ${r.plugin} → ${r.verdict}\n`); process.exit(r.verdict === 'pass' ? 0 : 1) })
    .catch((err) => { process.stderr.write(`失败: ${err.stack || err.message}\n`); process.exit(1) })
}
