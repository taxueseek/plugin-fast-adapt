// DSH 0.3.0-rc.1 环境适配与本地运行日志回归测试（MECE 四轴覆盖）。
// 覆盖：log-doctor（skipping profile bundle / 最新一次启动切片 / .pnpm 去重）、
// run-log doctor（四通道交叉核对）、fleet-sweep（skippedBundles 升级 BROKEN）、
// env-doctor（YAML 行内注释防伪插件 # / desktop 覆盖层按 APP 宿主版本比对）、
// upstream-packages（v0.3.0-alpha.1 移除的 dsh-client-ui-rewind）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, tmpDir } from './harness.mjs'
import { diagnoseLogs, parseInactiveEntries, parseSkippedBundles, sliceLatestBoot } from '../log-doctor.mjs'
import { correlateRuns } from '../run-log.mjs'
import { inspectPluginItem } from '../fleet-sweep.mjs'
import { execFileSync } from 'node:child_process'
import { parsePatchEntries, probeCuaReadiness, probeEnvironment, scanOverlay } from '../env-doctor.mjs'
import { dirFingerprint } from '../lib/fingerprint.mjs'
import { extractAnchors, listGuideVersions, loadGuides, parseGuideMarkdown, guideIndexUnreadable } from '../lib/guide-parser.mjs'
import { createPluginSnapshot } from '../lib/plugin-snapshot.mjs'
import { scanPlugin } from '../code-scan.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { runQuickSmoke, validateToolOutputSchemaDef, validateToolRegistrationDef } from '../quick-smoke.mjs'
import { scaffoldPlugin } from '../scaffold.mjs'
import { pathToFileURL } from 'node:url'
import { apply } from '../../lib/index.js'
import { RETIRED_PACKAGES, RISKY_IMPORTS } from '../lib/upstream-packages.mjs'
import { writeRunLog, RUN_KIND } from '../lib/runlog.mjs'
import { CORRELATE_VERDICT, HEALTH_STATUS, LIFECYCLE_STATE, LOG_DOCTOR_VERDICT } from '../lib/run-states.mjs'

function mkTmp(tag) {
  return tmpDir(`pfa-030-${tag}-`)
}

const SAMPLE_SKIP_LINE =
  'dsh: skipping profile bundle "dsh-files": Error: Plugin dsh-files@0.7.0 is incompatible with dsh 0.3.0-rc.1: requirements {"@deepseek-ai/dsh-tools":"^0.2.3-0"}. Running it may cause crashes or data loss. Exact-version exemption: not active.'

test('log-doctor：parseSkippedBundles 解析 DSH 0.3.0-rc.1 的 skipping profile bundle 并产出 incompatible-bundle 信号', () => {
  const skipped = parseSkippedBundles(`${SAMPLE_SKIP_LINE}\n${SAMPLE_SKIP_LINE}\n`)
  assert.strictEqual(skipped.length, 1, '相同跳过记录应去重并计次')
  assert.strictEqual(skipped[0].bundle, 'dsh-files')
  assert.strictEqual(skipped[0].package, 'dsh-files')
  assert.strictEqual(skipped[0].version, '0.7.0')
  assert.strictEqual(skipped[0].hostVersion, '0.3.0-rc.1')
  assert.strictEqual(skipped[0].count, 2)

  const logsDir = mkTmp('skip-signal')
  fs.writeFileSync(path.join(logsDir, 'dsh-web.log'), `${SAMPLE_SKIP_LINE}\ndsh web: http://127.0.0.1:3080/?token=abc\n`)
  const report = diagnoseLogs({ logsDir, crashDir: path.join(logsDir, 'no-crash') })
  assert.strictEqual(report.verdict, LOG_DOCTOR_VERDICT.HOST_FAILURE)
  assert.ok(report.signalSummary.some((s) => s.id === 'incompatible-bundle'), '应产出 incompatible-bundle 信号')
  assert.strictEqual(report.runs[0].skippedBundles.length, 1)
  assert.strictEqual(report.runs[0].skippedBundles[0].package, 'dsh-files')
})

test('log-doctor：多启动追加日志默认只诊断最新一次启动，allHistory 才回看历史', () => {
  const multiBoot = [
    'dsh: warning: 1 entry did not activate',
    'old-plugin (dsh-old): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package "old"',
    'dsh web: http://127.0.0.1:3080/?token=boot1',
    'some runtime log',
    SAMPLE_SKIP_LINE,
    'dsh web: http://127.0.0.1:3080/?token=boot2',
  ].join('\n')

  const sliced = sliceLatestBoot(multiBoot)
  assert.strictEqual(sliced.bootCount, 2)
  assert.strictEqual(sliced.scope, 'latest-boot')
  assert.ok(!sliced.text.includes('dsh-old'), '最新启动切片不应包含前一次启动的历史报错')
  assert.ok(sliced.text.includes('dsh-files'), '最新启动切片应保留本次启动的 skipping bundle')

  const logsDir = mkTmp('multiboot')
  fs.writeFileSync(path.join(logsDir, 'dsh-web.log'), multiBoot)

  const latest = diagnoseLogs({ logsDir, crashDir: path.join(logsDir, 'no-crash') })
  assert.strictEqual(latest.runs[0].scope, 'latest-boot')
  assert.strictEqual(latest.runs[0].bootCount, 2)
  assert.strictEqual(latest.runs[0].inactiveEntries.length, 0, '历史未激活不应污染最新启动诊断')
  assert.strictEqual(latest.runs[0].skippedBundles.length, 1)

  const full = diagnoseLogs({ logsDir, crashDir: path.join(logsDir, 'no-crash'), allHistory: true })
  assert.strictEqual(full.runs[0].scope, 'full')
  assert.strictEqual(full.runs[0].inactiveEntries.length, 1, 'allHistory 应保留历史未激活记录')
  assert.strictEqual(full.runs[0].skippedBundles.length, 1)
})

test('log-doctor：parseInactiveEntries 对 .pnpm 虚拟存储路径与常规路径归一去重', () => {
  const text = [
    'dsh: warning: 1 entry did not activate',
    'web-ui-agents (@linxin666/dsh-agents): failed to import: Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath \'./internal\' is not defined by "exports" in /opt/dsh/node_modules/.pnpm/@deepseek-ai+dsh-base@file+abc/node_modules/@deepseek-ai/dsh-subagent/package.json imported from /p/index.js',
    'dsh: warning: 1 entry did not activate',
    'web-ui-agents (@linxin666/dsh-agents): failed to import: Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath \'./internal\' is not defined by "exports" in /opt/dsh/node_modules/@deepseek-ai/dsh-subagent/package.json imported from /p/index.js',
  ].join('\n')
  const entries = parseInactiveEntries(text)
  assert.strictEqual(entries.length, 1, `同错不同 .pnpm 路径应归一为 1 条，实际 ${entries.length} 条`)
  assert.strictEqual(entries[0].count, 2)
})

test('run-log doctor：四通道交叉核对命中 skippedBundles 与 inactiveEntries（不再误判 host-log-clean）', () => {
  const runsDir = mkTmp('correlate-runs')
  const logsDir = mkTmp('correlate-logs')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const pastIso = new Date(Date.now() - 60_000).toISOString()
    writeRunLog({
      kind: RUN_KIND.RUN,
      time: pastIso,
      plugin: { name: 'dsh-files', version: '0.7.0' },
      phases: { scan: 'ok', smoke: 'ok', typecheck: 'ok', realSmoke: null },
      findings: 0,
      criticalOrHigh: 0,
      auditScore: 100,
      tool: {},
    }, { toolDir: null })
    writeRunLog({
      kind: RUN_KIND.RUN,
      time: pastIso,
      plugin: { name: '@taxueseek/argo-dsh', version: '1.0.0' },
      phases: { scan: 'ok', smoke: 'ok', typecheck: 'ok', realSmoke: null },
      findings: 0,
      criticalOrHigh: 0,
      auditScore: 100,
      tool: {},
    }, { toolDir: null })

    fs.writeFileSync(path.join(logsDir, 'dsh-web.log'), [
      SAMPLE_SKIP_LINE,
      'dsh: warning: 1 entry did not activate',
      'wide-research (@taxueseek/argo-dsh): Error: unknown env key',
      'dsh web: http://127.0.0.1:3080/?token=now',
    ].join('\n'))

    const report = correlateRuns({ logsDir, limit: 10 })
    const filesRow = report.plugins.find((p) => p.plugin === 'dsh-files')
    const argoRow = report.plugins.find((p) => p.plugin === '@taxueseek/argo-dsh')
    assert.ok(filesRow, '应包含 dsh-files')
    assert.strictEqual(filesRow.verdict, CORRELATE_VERDICT.LOG_HIT_SCAN_CLEAN)
    assert.ok(filesRow.hostLogHits.some((h) => h.what === 'skipped-bundle'), '应命中 skipped-bundle 通道')
    assert.ok(argoRow, '应包含 @taxueseek/argo-dsh')
    assert.strictEqual(argoRow.verdict, CORRELATE_VERDICT.LOG_HIT_SCAN_CLEAN)
    assert.ok(argoRow.hostLogHits.some((h) => h.what === 'inactive-entry'), '应命中 inactive-entry 通道')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('fleet-sweep：被宿主 skipping profile bundle 拦截的运行中插件升级为 BROKEN', () => {
  const dir = mkTmp('fleet-skip-plugin')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-files', version: '0.7.0', main: './lib/index.js' }))
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'export function apply() {}\n')

  const byProfile = new Map([['web', new Map([['dsh-files', { kind: 'skipped-bundle', message: 'Plugin dsh-files@0.7.0 is incompatible with dsh 0.3.0-rc.1' }]])]])
  const res = inspectPluginItem(
    { sourceType: 'INSTALLED', name: 'dsh-files', dir, profile: 'web', platform: 'web', state: LIFECYCLE_STATE.RUNNING, installed: true },
    { targetVersion: '0.3.0-rc.1', logFailuresByProfile: byProfile },
  )
  assert.strictEqual(res.healthStatus, HEALTH_STATUS.BROKEN, '被宿主跳过未加载的插件必须是 BROKEN')
  assert.ok(res.issues.some((i) => i.includes('宿主日志拦截')), `issues 应含宿主日志拦截说明，实际: ${res.issues.join(' | ')}`)
})

test('env-doctor：parsePatchEntries 忽略 - insert: 后的行内 YAML 注释，不再产出伪插件 #', () => {
  const yml = [
    '- insert: # 自动挂载段',
    '    - id: demo',
    '      name: dsh-demo',
    '- insert:   # 另一段注释',
    '    - id: another',
    '      name: "@scope/dsh-another"',
  ].join('\n')
  const entries = parsePatchEntries(yml)
  assert.ok(!entries.some((e) => /^-\s+#/.test(e)), `不应把注释 # 当成插件名，实际: ${JSON.stringify(entries)}`)
  assert.ok(entries.some((e) => e.includes('dsh-demo')))
  assert.ok(entries.some((e) => e.includes('@scope/dsh-another')))
})

test('env-doctor：desktop profile 覆盖层按 APP 宿主版本比对，不拿 npm 全局跨 minor 误报', () => {
  const fakeDshHome = mkTmp('desktop-overlay')
  const pkgDir = path.join(fakeDshHome, 'profiles', 'desktop', 'node_modules', '@deepseek-ai', 'dsh-client-ui-primitives')
  fs.mkdirSync(pkgDir, { recursive: true })
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-primitives', version: '0.2.2-rc.5' }))

  const prevHome = process.env.DSH_PFA_DSH_HOME
  process.env.DSH_PFA_DSH_HOME = fakeDshHome
  try {
    // 桌面 APP 为 0.2.2-rc.5，与 0.2.2-rc.5 一致，即使全局 npm 为 0.3.0-rc.1 也不应报跨 minor 脱节
    const findings = scanOverlay('desktop', '0.2.2-rc.5', { isDesktop: true, skipGlobalSibling: true })
    assert.strictEqual(findings.length, 0, `desktop 覆盖层与 APP 宿主同版本不应误报，实际: ${JSON.stringify(findings)}`)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_PFA_DSH_HOME
    else process.env.DSH_PFA_DSH_HOME = prevHome
  }
})

test('upstream-packages：v0.3.0-alpha.1 移除的 @deepseek-ai/dsh-client-ui-rewind 已纳入唯一真源', () => {
  assert.strictEqual(RETIRED_PACKAGES.has('@deepseek-ai/dsh-client-ui-rewind'), true)
  assert.strictEqual(RISKY_IMPORTS.has('@deepseek-ai/dsh-client-ui-rewind'), true)
})

test('upstream-packages：v0.3.0-rc.1 退役的 @deepseek-ai/dsh-cua-bundle 已纳入唯一真源', () => {
  assert.strictEqual(RETIRED_PACKAGES.has('@deepseek-ai/dsh-cua-bundle'), true)
  assert.strictEqual(RISKY_IMPORTS.has('@deepseek-ai/dsh-cua-bundle'), true)
})

test('env-doctor：probeEnvironment(null) 仅探宿主环境且不抛出 ERR_INVALID_ARG_TYPE', () => {
  const env = probeEnvironment(null, { skipProcesses: true })
  assert.strictEqual(env.target, null)
  assert.strictEqual(env.activation.checked, false)
  assert.strictEqual(env.activation.verdict, 'N/A')
  assert.strictEqual(env.falseGreen.checked, false)
})

function assertMatchesToolOutputSchema(schema, value, label) {
  assert.strictEqual(typeof value, 'object', `${label}: 输出必须是对象`)
  assert.notStrictEqual(value, null, `${label}: 输出不能为 null`)
  const props = schema?.properties || {}
  for (const [key, propSchema] of Object.entries(props)) {
    if (!Object.hasOwn(value, key)) continue
    const v = value[key]
    assert.notStrictEqual(v, undefined, `${label}.${key}: 不得显式返回 undefined`)
    if (propSchema.type === 'string') assert.strictEqual(typeof v, 'string', `${label}.${key} must be a string, got ${JSON.stringify(v)}`)
    else if (propSchema.type === 'number') assert.ok(typeof v === 'number' && Number.isFinite(v), `${label}.${key} must be a finite number`)
    else if (propSchema.type === 'boolean') assert.strictEqual(typeof v, 'boolean', `${label}.${key} must be a boolean`)
    else if (propSchema.type === 'array') assert.ok(Array.isArray(v), `${label}.${key} must be an array`)
    else if (propSchema.type === 'object') assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v), `${label}.${key} must be a plain object`)
  }
}

test('lib/index.js：原生工具在缺省 pluginDir 与可选字段为空时严格满足 output.schema（Issue #1 回归）', async () => {
  const registeredTools = []
  const fakeCtx = {
    provide() {},
    tools: { register: (t) => { registeredTools.push(t); return () => {} } },
    get() { return null },
    on() { return () => {} },
  }
  apply(fakeCtx, {})
  const doctor = registeredTools.find((t) => t.name === 'dsh_fast_adapt_doctor')
  const smoke = registeredTools.find((t) => t.name === 'dsh_fast_adapt_smoke')
  const audit = registeredTools.find((t) => t.name === 'dsh_fast_adapt_audit')

  const rootDir = path.resolve(import.meta.dirname, '../..')
  const missingEntryDir = mkTmp('missing-entry')
  fs.writeFileSync(path.join(missingEntryDir, 'package.json'), JSON.stringify({ name: 'missing-entry-demo', version: '0.1.0', main: './lib/index.js' }))

  const prevNoLog = process.env.DSH_PFA_NO_LOG
  process.env.DSH_PFA_NO_LOG = '1'
  try {
    // 1) doctor 不传 pluginDir（Issue #1 现象 1 & 2）
    const docNoDir = await doctor.execute({})
    assertMatchesToolOutputSchema(doctor.output.schema, docNoDir, 'doctor(no pluginDir)')
    assert.strictEqual(docNoDir.activation, 'N/A')
    assert.strictEqual(Object.hasOwn(docNoDir, 'prBaseline'), false)

    // 2) doctor 传入目录
    const docWithDir = await doctor.execute({ pluginDir: rootDir })
    assertMatchesToolOutputSchema(doctor.output.schema, docWithDir, 'doctor(with pluginDir)')

    // 3) smoke 成功路径（Issue #1 现象 3：成功时 error 不得为 null）
    const smokeOk = await smoke.execute({ pluginDir: rootDir })
    assertMatchesToolOutputSchema(smoke.output.schema, smokeOk, 'smoke(success)')
    assert.strictEqual(smokeOk.success, true)
    assert.strictEqual(Object.hasOwn(smokeOk, 'error'), false)

    // 4) smoke 失败路径（入口缺失时 entry 不得为 null，error 为字符串）
    const smokeFail = await smoke.execute({ pluginDir: missingEntryDir })
    assertMatchesToolOutputSchema(smoke.output.schema, smokeFail, 'smoke(fail)')
    assert.strictEqual(smokeFail.success, false)
    assert.strictEqual(typeof smokeFail.error, 'string')
    assert.strictEqual(Object.hasOwn(smokeFail, 'entry'), false)

    // 5) audit 路径
    const auditRes = await audit.execute({ pluginDir: rootDir })
    assertMatchesToolOutputSchema(audit.output.schema, auditRes, 'audit')
  } finally {
    if (prevNoLog === undefined) delete process.env.DSH_PFA_NO_LOG
    else process.env.DSH_PFA_NO_LOG = prevNoLog
  }
})

test('guide-parser：v0.3.0-rc.2 指南不把替代 API 或 UI 面包屑误提取为移除成员', () => {
  const agentGuide = parseGuideMarkdown(`---
kind: upgrade-guide
description: "Tests that use AgentRegistry.register() must migrate."
---
# Register test Agents

## Change

\`@deepseek-ai/dsh-agent\` no longer exposes \`ctx.agents.register(agent)\`. Production callers create or resume Agents through \`ctx.agents.create()\`, \`ctx.agents.resume()\`, or \`ctx.agents.createFromData()\` and receive an \`AgentHandle\`. Tests use \`registerTestAgent(ctx, agent)\`.

## Migration

1. Replace \`await ctx.agents.register(agent)\` or \`ctx.agents.register(agent)\` with \`registerTestAgent(ctx, agent)\`.
2. Production code uses \`ctx.agents.create()\`, \`resume()\`, or \`createFromData()\` and disposes the returned \`AgentHandle\`.
`)
  const agentAnchors = extractAnchors(agentGuide.change, agentGuide.migration)
  assert.ok(agentAnchors.members.includes('ctx.agents.register'), '应保留真实移除的 ctx.agents.register')
  assert.ok(!agentAnchors.members.includes('ctx.agents.create'), `不应把替代 API ctx.agents.create 误标为移除: ${JSON.stringify(agentAnchors.members)}`)
  assert.ok(!agentAnchors.members.includes('ctx.agents.resume'), `不应把替代 API ctx.agents.resume 误标为移除: ${JSON.stringify(agentAnchors.members)}`)
  assert.ok(!agentAnchors.members.includes('ctx.agents.createFromData'), `不应把替代 API ctx.agents.createFromData 误标为移除: ${JSON.stringify(agentAnchors.members)}`)
  assert.ok(!agentAnchors.members.includes('createFromData'), `不应把替代 API createFromData 误标为移除: ${JSON.stringify(agentAnchors.members)}`)

  const catalogGuide = parseGuideMarkdown(`---
kind: upgrade-guide
description: "Catalog changes."
---
# pi-ai 1.10.0 model catalog changes

## Change

Removes \`claude-fable-5\` from \`github-copilot\`.

## Migration

1. In Settings → Models, check each affected provider.
`)
  const catalogAnchors = extractAnchors(catalogGuide.change, catalogGuide.migration)
  assert.ok(!catalogAnchors.members.includes('Settings'), `不应把 UI 路径 Settings → Models 当作移除成员: ${JSON.stringify(catalogAnchors.members)}`)
  assert.ok(!catalogAnchors.introduced.includes('Models'), `不应把 UI 路径 Settings → Models 当作新符号: ${JSON.stringify(catalogAnchors.introduced)}`)
})

test('quick-smoke：静态拦截 DSH 不支持的 tool output.schema（如数组联合 type）', async () => {
  const issues = validateToolOutputSchemaDef({ type: 'object', properties: { err: { type: ['string', 'null'] } } })
  assert.strictEqual(issues.length, 1)
  assert.match(issues[0], /output\.schema\.properties\.err\.type/)

  const dir = mkTmp('bad-tool-schema')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bad-schema-demo', version: '0.1.0', type: 'module', main: './index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), `
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'bad_tool',
    output: { schema: { type: 'object', properties: { err: { type: ['string', 'null'] } } } },
    execute: async () => ({}),
  })
}
`)
  const smoke = await runQuickSmoke(dir)
  assert.strictEqual(smoke.success, false)
  assert.strictEqual(smoke.stage, 'tool_schema')
  assert.match(smoke.error, /bad_tool\.output\.schema\.properties\.err\.type/)
})

test('plugin-snapshot：单遍快照在 scanPlugin 与 auditPlugin 间复用词法缓存', () => {
  const dir = mkTmp('snapshot-reuse')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'snap-demo', version: '0.1.0', type: 'module', main: './src/index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' } }))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export const name = "snap-demo"\nexport function apply() {}\n')

  const snap = createPluginSnapshot(dir)
  assert.strictEqual(snap.entries.length, 1)
  const firstRef = snap.entries[0].scanFull()
  const scanRes = scanPlugin(dir, [], { verifyHost: false, snapshot: snap })
  const auditRes = auditPlugin(dir, { hostInfo: null, hostLibText: null, snapshot: snap })
  assert.strictEqual(snap.entries[0].scanFull(), firstRef, '同快照多次 scanFull 应命中缓存引用')
  assert.strictEqual(scanRes.scannedFiles, 1)
  assert.strictEqual(auditRes.overallScore, 100)
})

test('run.mjs --fix：一步编排支持 dry-run 与 --apply 备份修补', () => {
  const dir = mkTmp('run-fix-flow')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fix-flow-demo', version: '0.1.0', type: 'module', main: './index.js',
    dependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' },
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "fix-flow-demo"\nexport function apply() {}\n')

  const runScript = path.resolve(import.meta.dirname, '../run.mjs')
  const dryOut = JSON.parse(execFileSync(process.execPath, [runScript, dir, '--compact', '--offline', '--no-log', '--no-typecheck', '--fix'], { encoding: 'utf8' }))
  assert.strictEqual(dryOut.fix.mode, 'dry-run')
  assert.strictEqual(dryOut.fix.moves, 1)
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies?.['@deepseek-ai/dsh'], 'dry-run 不应改盘')

  const applyOut = JSON.parse(execFileSync(process.execPath, [runScript, dir, '--compact', '--offline', '--no-log', '--no-typecheck', '--fix', '--apply'], { encoding: 'utf8' }))
  assert.strictEqual(applyOut.fix.mode, 'applied')
  assert.strictEqual(applyOut.fix.moves, 1)
  assert.ok(applyOut.fix.backupRel, 'apply 应先备份再落盘')
  const updatedPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  assert.strictEqual(updatedPkg.dependencies?.['@deepseek-ai/dsh'], undefined)
  assert.strictEqual(updatedPkg.peerDependencies?.['@deepseek-ai/dsh'], '^0.3.0-rc.2')
})

test('env-doctor：probeCuaReadiness 按平台、宿主版本与配置准确判定 CUA 就绪度', () => {
  const ready = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.2' }, profiles: ['web', 'cua-mcp'], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(ready.verdict, 'ready')
  assert.strictEqual(ready.cuaMcpProfile, true)

  const needEnable = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.2' }, profiles: ['web'], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(needEnable.verdict, 'needs-enable')
  assert.strictEqual(needEnable.cuaDefaultEnabled, false)

  const rc3Default = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.3' }, profiles: ['web'], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(rc3Default.cuaDefaultEnabled, true)
  assert.strictEqual(rc3Default.verdict, 'ready', 'DSH 0.3.0-rc.3 起 CUA 插件默认启用，未显式配置也应就绪')

  const rc3DisabledPatch = path.join(mkTmp('cua-disabled'), 'cordis.patch.yml')
  fs.writeFileSync(rc3DisabledPatch, '- id: ui-cua\n  name: "@deepseek-ai/dsh-cua"\n  config:\n    enabled: false\n')
  const rc3Disabled = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.3' }, profiles: ['web'], installedPlugins: [{ patchFile: rc3DisabledPatch }], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(rc3Disabled.uiCuaDisabled, true)
  assert.strictEqual(rc3Disabled.verdict, 'needs-enable', '显式 enabled: false 应覆盖 rc.3 默认启用')

  const rc2EnabledPatch = path.join(mkTmp('cua-enabled'), 'cordis.patch.yml')
  fs.writeFileSync(rc2EnabledPatch, '- id: ui-cua\n  name: "@deepseek-ai/dsh-cua"\n  config:\n    enabled: true\n')
  const rc2Enabled = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.2' }, profiles: ['web'], installedPlugins: [{ patchFile: rc2EnabledPatch }], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(rc2Enabled.uiCuaEnabled, true)
  assert.strictEqual(rc2Enabled.verdict, 'ready', 'rc.2 需显式开启 ui-cua 或使用 cua-mcp profile')

  const needUpgrade = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.1' }, profiles: ['cua-mcp'], platform: 'darwin', release: '24.3.0' })
  assert.strictEqual(needUpgrade.verdict, 'needs-upgrade')

  const wsl = probeCuaReadiness({ globalDsh: { version: '0.3.0-rc.2' }, profiles: ['cua-mcp'], platform: 'linux', release: '5.15.0-microsoft-standard-WSL2' })
  assert.strictEqual(wsl.verdict, 'unsupported-os')
  assert.strictEqual(wsl.isWsl, true)
})

test('lib/index.js：dsh_fast_adapt_batch 单回合批量审查多个插件并产出 CUA 验收单', async () => {
  const registeredTools = []
  apply({ provide() {}, tools: { register: (t) => { registeredTools.push(t); return () => {} } }, get() { return null }, on() { return () => {} } }, {})
  const batchTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_batch')
  assert.ok(batchTool, '应注册 dsh_fast_adapt_batch 工具')

  const p1 = mkTmp('batch-core')
  fs.writeFileSync(path.join(p1, 'package.json'), JSON.stringify({ name: 'batch-core-demo', version: '0.1.0', type: 'module', main: './index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' } }))
  fs.writeFileSync(path.join(p1, 'index.js'), 'export const name = "batch-core-demo"\nexport function apply() {}\n')

  const p2 = mkTmp('batch-ui')
  fs.writeFileSync(path.join(p2, 'package.json'), JSON.stringify({
    name: 'batch-ui-demo', version: '0.1.0', type: 'module', main: './index.js',
    dsh: { client: { entry: './index.js' } },
    dependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' },
  }))
  fs.writeFileSync(path.join(p2, 'index.js'), 'export const name = "batch-ui-demo"\nexport function apply() {}\n')

  const out = await batchTool.execute({ pluginDirs: [p1, p2], fix: true })
  assertMatchesToolOutputSchema(batchTool.output.schema, out, 'batch')
  assert.strictEqual(out.total, 2)
  const r1 = out.results.find((r) => r.plugin.startsWith('batch-core-demo'))
  const r2 = out.results.find((r) => r.plugin.startsWith('batch-ui-demo'))
  assert.strictEqual(r1.cuaVerify, undefined, '非客户端插件不应生成 CUA 验收单')
  assert.ok(r2.cuaVerify && r2.cuaVerify.mcp === 'dsh --profile cua-mcp', '客户端插件应生成 CUA 验收单')
  assert.strictEqual(r2.fix.moves, 1, 'fix=true 应检出 peer-deps 迁移')
})

test('fingerprint：构建或修改 dist/ 产物必须触发指纹失效（防 UNBUILT/dist-only 缓存假绿）', () => {
  const dir = mkTmp('fp-dist')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fp-dist-demo', version: '1.0.0', main: './dist/index.js' }))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function apply() {}\n')
  const before = dirFingerprint(dir)
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'export function apply() {}\n')
  const after = dirFingerprint(dir)
  assert.notStrictEqual(after, before, '新增 dist/index.js 必须改变目录指纹')
})

test('lib/index.js：dsh_fast_adapt_batch 单个坏目录不拖垮整批且输出满足 schema', async () => {
  const registeredTools = []
  apply({ provide() {}, tools: { register: (t) => { registeredTools.push(t); return () => {} } }, get() { return null }, on() { return () => {} } }, {})
  const batchTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_batch')

  const okDir = mkTmp('batch-partial-ok')
  fs.writeFileSync(path.join(okDir, 'package.json'), JSON.stringify({ name: 'batch-partial-ok', version: '0.1.0', type: 'module', main: './index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' } }))
  fs.writeFileSync(path.join(okDir, 'index.js'), 'export const name = "batch-partial-ok"\nexport function apply() {}\n')
  const missingDir = path.join(okDir, 'nonexistent-plugin')

  const out = await batchTool.execute({ pluginDirs: [okDir, missingDir] })
  assertMatchesToolOutputSchema(batchTool.output.schema, out, 'batch(partial-error)')
  assert.strictEqual(out.total, 2)
  assert.strictEqual(out.passed, 1)
  assert.strictEqual(out.failed, 1)
  const bad = out.results.find((r) => r.dir === path.resolve(missingDir))
  assert.strictEqual(bad.ok, false)
  assert.strictEqual(typeof bad.error, 'string')
})

test('guide-parser：预编译指南索引缓存命中且目录变更自动失效', () => {
  const gRoot = mkTmp('guide-idx')
  const v1 = path.join(gRoot, 'v0.3.0-rc.1', 'cua-retired')
  fs.mkdirSync(v1, { recursive: true })
  fs.writeFileSync(path.join(v1, 'guide.md'), '# Retired\n\n## Change\n\nRemoved `@deepseek-ai/dsh-cua-bundle`.\n\n## Migration\n\n1. Remove it.\n')
  assert.deepStrictEqual(listGuideVersions(gRoot), ['v0.3.0-rc.1'])
  assert.strictEqual(loadGuides(gRoot, 'v0.3.0-rc.1').length, 1)

  const v2 = path.join(gRoot, 'v0.3.0-rc.2', 'agent-reg')
  fs.mkdirSync(v2, { recursive: true })
  fs.writeFileSync(path.join(v2, 'guide.md'), '# Agent\n\n## Change\n\nRemoved `ctx.agents.register`.\n\n## Migration\n\n1. Use `registerTestAgent`.\n')
  assert.deepStrictEqual(listGuideVersions(gRoot), ['v0.3.0-rc.1', 'v0.3.0-rc.2'])
  assert.strictEqual(loadGuides(gRoot, 'v0.3.0-rc.2')[0].anchors.members[0], 'ctx.agents.register')
})

test('guide-parser：一份 guide.md 读不到只丢它自己，失败进清单且后续主题不连坐（2026-12-18 四态收口残留）', () => {
  const gRoot = mkTmp('guide-partial')
  const v = path.join(gRoot, 'v0.3.0-rc.1')
  // guide.md 是目录：readFileSync 必抛 EISDIR。旧实现整版一个 catch，好主题排在它后面被连坐吞掉。
  fs.mkdirSync(path.join(v, 'a-bad', 'guide.md'), { recursive: true })
  const good = path.join(v, 'z-good')
  fs.mkdirSync(good, { recursive: true })
  fs.writeFileSync(path.join(good, 'guide.md'), '# Good\n\n## Change\n\nRemoved `ctx.goodSymbol`.\n\n## Migration\n\n1. Use other.\n')
  assert.deepStrictEqual(listGuideVersions(gRoot), ['v0.3.0-rc.1'], '版本要注册（有一份指南读到了）')
  const guides = loadGuides(gRoot, 'v0.3.0-rc.1')
  assert.strictEqual(guides.length, 1, '好主题不能被坏主题连坐')
  assert.strictEqual(guides[0].topic, 'z-good')
  const unreadable = guideIndexUnreadable(gRoot)
  assert.strictEqual(unreadable.length, 1)
  assert.strictEqual(unreadable[0].file, 'v0.3.0-rc.1/a-bad/guide.md')
  assert.ok(unreadable[0].error, '失败要带错误码')
})

test('guide-parser：无故障时 guideIndexUnreadable 为空（成功路径形状不变）', () => {
  const gRoot = mkTmp('guide-clean')
  const dir = path.join(gRoot, 'v0.3.0-rc.1', 'only')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'guide.md'), '# Only\n\n## Change\n\nRemoved `ctx.onlySymbol`.\n\n## Migration\n\n1. Use other.\n')
  assert.strictEqual(loadGuides(gRoot, 'v0.3.0-rc.1').length, 1)
  assert.deepStrictEqual(guideIndexUnreadable(gRoot), [])
})

test('编排报告：指南部分读不到时 scan.unreadableGuides 不被投影丢弃（双轴审查收口）', async () => {
  // code-scan 已在报告里带 unreadableGuides，但编排层逐字段重建 report.scan 时曾把它丢掉，
  // run.mjs 主输出看不到「这轮指南没读全」。这里用显式指南根 + 跨版本窗口触发真扫描钉住投影。
  const { runPluginCheck } = await import('../lib/engine.mjs')
  const gRoot = mkTmp('guide-proj')
  const v = path.join(gRoot, 'v0.3.0-rc.1')
  fs.mkdirSync(path.join(v, 'a-bad', 'guide.md'), { recursive: true })
  const good = path.join(v, 'z-good')
  fs.mkdirSync(good, { recursive: true })
  fs.writeFileSync(path.join(good, 'guide.md'), '# Good\n\n## Change\n\nRemoved `ctx.goodSymbol`.\n\n## Migration\n\n1. Use other.\n')
  const plugDir = mkTmp('guide-proj-plug')
  fs.writeFileSync(path.join(plugDir, 'package.json'), JSON.stringify({ name: 'proj-plug', version: '1.0.0', type: 'module', main: 'index.js' }))
  fs.writeFileSync(path.join(plugDir, 'index.js'), 'ctx.goodSymbol()\n')
  const res = await runPluginCheck(plugDir, { toolDir: path.resolve(import.meta.dirname, '..'), offline: true, noSmoke: true, noTypecheck: true, noLog: true, guideRoot: gRoot, targetVersion: '0.3.0-rc.1', fromVersion: '0.2.3-alpha.1' })
  assert.ok(res.output?.scan, `应产出 scan 报告，实得 keys=${Object.keys(res.output || {})}`)
  assert.ok(res.output.scan.unreadableGuides?.length >= 1, `scan 必须带 unreadableGuides，实得=${JSON.stringify(res.output.scan.unreadableGuides)}`)
  assert.ok(res.output.scan.unreadableGuides[0].file.includes('a-bad'), '清单要指向读不到的那份')
})

test('run.mjs：客户端插件自动附带 CUA 验收单，默认产出 fixPlan（dry-run 不改盘）', () => {
  const dir = mkTmp('auto-cua-fixplan')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'client-auto-cua', version: '0.1.0', type: 'module', main: './index.js',
    dsh: { client: { platform: 'web', inject: [] } },
    dependencies: { '@deepseek-ai/dsh': '^0.3.0-rc.2' },
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "client-auto-cua"\nexport function apply() {}\n')
  const runScript = path.resolve(import.meta.dirname, '../run.mjs')
  const out = JSON.parse(execFileSync(process.execPath, [runScript, dir, '--offline', '--no-smoke', '--no-typecheck', '--no-log', '--target', '0.3.0-rc.2'], { encoding: 'utf8' }))
  assert.ok(out.cuaVerifyPlan && out.cuaVerifyPlan.mcp === 'dsh --profile cua-mcp', '客户端插件无需 --cua-plan 即自动附带验收单')
  assert.ok(out.fixPlan && out.fixPlan.moves === 1, '默认产出修补计划')
  assert.strictEqual(out.fixPlan.mode, 'dry-run')
  assert.strictEqual(out.fix, undefined, '未传 --fix 时只给 fixPlan，不生成 fix 动作结果')
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies['@deepseek-ai/dsh'], 'dry-run 不得修改 package.json')
  fs.rmSync(dir, { recursive: true, force: true })
})

function assertValidContentBlocks(rendered, label) {
  assert.ok(Array.isArray(rendered), `${label}: output.render 必须返回 ContentBlock[] 数组，实得 ${typeof rendered}`)
  assert.ok(rendered.length > 0, `${label}: output.render 返回数组不能为空`)
  assert.strictEqual(typeof rendered.some, 'function', `${label}: 返回值必须支持 Array.prototype.some`)
  for (const [i, block] of rendered.entries()) {
    assert.ok(block && typeof block === 'object' && !Array.isArray(block), `${label}[${i}]: ContentBlock 必须是对象`)
    assert.strictEqual(block.type, 'text', `${label}[${i}].type 应为 text`)
    assert.strictEqual(typeof block.text, 'string', `${label}[${i}].text 必须是字符串`)
    assert.ok(!block.text.includes('undefined'), `${label}[${i}].text 不应包含 undefined: ${block.text}`)
  }
  return rendered.map((b) => b.text).join('\n')
}

test('lib/index.js：四个原生工具 output.render 遵循 DSH 0.3 (args, value) => ContentBlock[] 契约（Issue #1 追评回归）', () => {
  const registeredTools = []
  apply({ provide() {}, tools: { register: (t) => { registeredTools.push(t); return () => {} } }, get() { return null }, on() { return () => {} } }, {})
  const byName = Object.fromEntries(registeredTools.map((t) => [t.name, t]))

  const auditText = assertValidContentBlocks(
    byName.dsh_fast_adapt_audit.output.render(
      { pluginDir: '/wrong/args', plugin: 'WRONG_FROM_ARGS' },
      { plugin: 'demo-plugin', overallScore: 92, scores: {}, priorityCounts: { P0: 1, P1: 2 }, blockers: [] },
    ),
    'dsh_fast_adapt_audit',
  )
  assert.ok(auditText.includes('demo-plugin') && auditText.includes('92/100') && auditText.includes('P0阻断: 1'), `audit 渲染错位: ${auditText}`)
  assert.ok(!auditText.includes('WRONG_FROM_ARGS'), `audit 不应读取 args 字段: ${auditText}`)

  const doctorText = assertValidContentBlocks(
    byName.dsh_fast_adapt_doctor.output.render(
      { pluginDir: '/wrong/args', hostVersion: 'WRONG_ARGS' },
      { hostVersion: '0.3.0-rc.2', nodeRuntime: 'ok', desktopHostVersion: '0.3.0-rc.2', cuaReadiness: 'ready', overlayFindings: 0, ghostHostVerdict: 'clean', activation: 'READY', prBaseline: 'clean' },
    ),
    'dsh_fast_adapt_doctor',
  )
  assert.ok(doctorText.includes('0.3.0-rc.2') && doctorText.includes('READY') && doctorText.includes('PR基线: clean'), `doctor 渲染错位: ${doctorText}`)

  const smokeOkText = assertValidContentBlocks(
    byName.dsh_fast_adapt_smoke.output.render(
      { pluginDir: '/wrong/args', success: false, error: 'WRONG_ARGS' },
      { success: true, entry: 'dist/index.js', registeredToolsCount: 3, undeclaredInjectAccess: [] },
    ),
    'dsh_fast_adapt_smoke(ok)',
  )
  assert.ok(smokeOkText.includes('通过') && smokeOkText.includes('dist/index.js') && smokeOkText.includes('3 个'), `smoke(ok) 渲染错位: ${smokeOkText}`)

  const smokeFailText = assertValidContentBlocks(
    byName.dsh_fast_adapt_smoke.output.render(
      { pluginDir: '/wrong/args', success: true },
      { success: false, registeredToolsCount: 0, undeclaredInjectAccess: [], error: 'entry missing' },
    ),
    'dsh_fast_adapt_smoke(fail)',
  )
  assert.ok(smokeFailText.includes('失败') && smokeFailText.includes('entry missing'), `smoke(fail) 渲染错位: ${smokeFailText}`)

  const batchText = assertValidContentBlocks(
    byName.dsh_fast_adapt_batch.output.render(
      { pluginDirs: ['/a'], total: 999 },
      { hostVersion: '0.3.0-rc.2', cuaReadiness: 'ready', total: 2, passed: 1, failed: 1, results: [] },
    ),
    'dsh_fast_adapt_batch',
  )
  assert.ok(batchText.includes('0.3.0-rc.2') && batchText.includes('共 2 个') && batchText.includes('通过 1') && batchText.includes('阻断 1'), `batch 渲染错位: ${batchText}`)
})

test('scaffold.mjs：tool 形态脚手架生成的 output.render 遵循 DSH 0.3 (args, value) => ContentBlock[] 契约', async () => {
  const outDir = path.join(mkTmp('scaffold-tool-render'), 'dsh-echo')
  const res = await scaffoldPlugin({ coordinate: 'acme/echo', form: 'tool', outDir, harnessVersion: '0.3.0-rc.2', autoSmoke: true })
  assert.strictEqual(res.smoke.success, true, `脚手架冒烟应通过: ${res.smoke.error}`)

  const mod = await import(`${pathToFileURL(path.join(outDir, 'lib', 'index.js')).href}?t=${Date.now()}`)
  const registered = []
  mod.apply({ tools: { register: (t) => { registered.push(t); return () => {} } } })
  assert.strictEqual(registered.length, 1)
  const tool = registered[0]
  const rendered = tool.output.render({ text: 'WRONG_FROM_ARGS' }, { text: 'HELLO_VALUE' })
  assert.deepStrictEqual(rendered, [{ type: 'text', text: 'HELLO_VALUE' }])
  fs.rmSync(path.dirname(outDir), { recursive: true, force: true })
})

test('quick-smoke：静态拦截旧单参 output.render、缺失 render、保留名 run_code 与非法 timeoutMs', async () => {
  const oneArgIssues = validateToolRegistrationDef({
    name: 'legacy_render_tool',
    output: { schema: { type: 'object', properties: { text: { type: 'string' } } }, render: (r) => r.text },
  })
  assert.ok(oneArgIssues.some((m) => m.includes('output.render')), `应拦截单参旧签名 render: ${JSON.stringify(oneArgIssues)}`)

  const missingRenderIssues = validateToolRegistrationDef({
    name: 'no_render_tool',
    output: { schema: { type: 'object', properties: {} } },
  })
  assert.ok(missingRenderIssues.some((m) => m.includes('output.render')), `应拦截缺失 render: ${JSON.stringify(missingRenderIssues)}`)

  const reservedIssues = validateToolRegistrationDef({ name: 'run_code', timeoutMs: -1 })
  assert.ok(reservedIssues.some((m) => m.includes('run_code')), `应拦截保留名 run_code: ${JSON.stringify(reservedIssues)}`)
  assert.ok(reservedIssues.some((m) => m.includes('timeoutMs')), `应拦截非法 timeoutMs: ${JSON.stringify(reservedIssues)}`)

  const validIssues = validateToolRegistrationDef({
    name: 'good_tool',
    timeoutMs: 5000,
    output: { schema: { type: 'object', properties: { text: { type: 'string' } } }, render: (_args, r = {}) => [{ type: 'text', text: String(r.text || '') }] },
  })
  assert.deepStrictEqual(validIssues, [], `合法双参 render 不应误报: ${JSON.stringify(validIssues)}`)

  const dir = mkTmp('legacy-render-smoke')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'legacy-render-demo', version: '0.1.0', type: 'module', main: './index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), `
export const inject = ['tools']
export function apply(ctx) {
  ctx.tools.register({
    name: 'legacy_tool',
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } } }, render: (r) => String(r.ok) },
    execute: async () => ({ ok: true }),
  })
}
`)
  const smoke = await runQuickSmoke(dir)
  assert.strictEqual(smoke.success, false)
  assert.strictEqual(smoke.stage, 'tool_schema')
  assert.match(smoke.error, /legacy_tool\.output\.render/)
  fs.rmSync(dir, { recursive: true, force: true })
})

// ── 读不到不等于没有（2026-12-18：同一根因的第四处）─────────────────────────
// 旧实现里日志目录读不到时 listLogFiles 把异常吞成空数组，诊断给 clean；
// run-log doctor 拿不到宿主日志，每个插件都判 host-log-clean「状态一致」。
// 与 seams 扫到 300 个文件就报 absent、fleet 目录解析不到硬造 100 分同根因：
// 把「没读到」当成「没有」。现在读不到与「读到但一份都没有」都判 unknown，并披露读取窗口。

test('log-doctor：日志目录读不到 → unknown 并带 dirError，不给 clean', () => {
  const report = diagnoseLogs({ logsDir: path.join(mkTmp('missing-logs'), 'nope'), crashDir: path.join(os.tmpdir(), 'pfa-no-crash') })
  assert.strictEqual(report.verdict, LOG_DOCTOR_VERDICT.UNKNOWN, '读不到日志不能判干净')
  assert.ok(report.dirError, '要披露读不到的原因')
  assert.strictEqual(report.available, 0)
})

test('log-doctor：目录可读但一份日志都没有 → unknown，不给 clean', () => {
  const dir = mkTmp('empty-logs')
  const report = diagnoseLogs({ logsDir: dir, crashDir: path.join(dir, 'no-crash') })
  assert.strictEqual(report.verdict, LOG_DOCTOR_VERDICT.UNKNOWN)
  assert.strictEqual(report.dirError, null)
  assert.strictEqual(report.available, 0)
})

test('log-doctor：读到日志且无信号 → clean；只读了一部分要披露 available 与 truncated', () => {
  const dir = mkTmp('window-logs')
  for (let i = 0; i < 7; i++) fs.writeFileSync(path.join(dir, `dsh-web-${i}.log`), 'dsh web: http://127.0.0.1:3080/\n')
  const report = diagnoseLogs({ logsDir: dir, limit: 3, crashDir: path.join(dir, 'no-crash') })
  assert.strictEqual(report.verdict, LOG_DOCTOR_VERDICT.CLEAN)
  assert.strictEqual(report.scanned, 3)
  assert.strictEqual(report.available, 7)
  assert.strictEqual(report.truncated, true, '只读了一部分要如实披露')
})

test('run-log doctor：宿主日志读不到 → 插件结论 host-log-unknown，不给「状态一致」', () => {
  const runsDir = mkTmp('correlate-unknown-runs')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    writeRunLog({
      kind: RUN_KIND.RUN,
      time: new Date().toISOString(),
      plugin: { name: 'dsh-quiet', version: '1.0.0' },
      phases: { scan: 'ok', smoke: 'ok', typecheck: 'ok', realSmoke: null },
      findings: 0,
      criticalOrHigh: 0,
      auditScore: 100,
      tool: {},
    }, { toolDir: null })
    const report = correlateRuns({ logsDir: path.join(runsDir, 'no-such-logs'), limit: 10 })
    assert.strictEqual(report.host.verdict, LOG_DOCTOR_VERDICT.UNKNOWN)
    assert.ok(report.host.dirError, '宿主侧要披露读不到')
    const row = report.plugins.find((p) => p.plugin === 'dsh-quiet')
    assert.ok(row, '应有该插件的行')
    assert.strictEqual(row.verdict, CORRELATE_VERDICT.HOST_LOG_UNKNOWN, '没有宿主日志不能判「状态一致」')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('log-doctor：崩溃报告目录读不到（不是不存在）→ unknown 并带 crashDirError，不给 clean', () => {
  const dir = mkTmp('crashdir-logs')
  for (let i = 0; i < 2; i++) fs.writeFileSync(path.join(dir, `dsh-web-${i}.log`), 'dsh web: http://127.0.0.1:3080/\n')
  // 崩溃目录位置放一个普通文件：readdir 抛 ENOTDIR，确定性复现「读不到」且不依赖权限
  const notADir = path.join(mkTmp('crashdir-notdir'), 'crash-is-a-file')
  fs.writeFileSync(notADir, 'x')
  const broken = diagnoseLogs({ logsDir: dir, crashDir: notADir })
  assert.strictEqual(broken.crashDirError, 'ENOTDIR', '读不到要如实披露原因')
  assert.strictEqual(broken.verdict, LOG_DOCTOR_VERDICT.UNKNOWN, '崩溃报告这一路没核查，不能判 clean')

  // 对照：崩溃目录不存在是常态（没崩过），不影响 clean
  const ok = diagnoseLogs({ logsDir: dir, crashDir: path.join(dir, 'no-crash') })
  assert.strictEqual(ok.crashDirError, null, '目录不存在不算读不到')
  assert.strictEqual(ok.verdict, LOG_DOCTOR_VERDICT.CLEAN)
})

test('log-doctor：默认过滤非宿主插件日志（maintain-/env-sweeper-），不把 startup 日志挤出窗口，allLogs 可含入', () => {
  const dir = mkTmp('filter-non-host-logs')
  const old = new Date('2026-12-15T01:00:00Z')
  const newer = new Date('2026-12-20T01:00:00Z')
  const startup = path.join(dir, 'startup-2026-12-15.log')
  fs.writeFileSync(startup, '  error: StartupError\n    EADDRINUSE\n')
  fs.utimesSync(startup, old, old)
  for (let i = 0; i < 6; i++) {
    const p = path.join(dir, `maintain-2026122${i}.log`)
    fs.writeFileSync(p, 'maintenance ok\n')
    fs.utimesSync(p, newer, newer)
  }
  const filtered = diagnoseLogs({ logsDir: dir, limit: 5, crashDir: path.join(dir, 'no-crash') })
  assert.strictEqual(filtered.skippedNonHost, 6, '应披露跳过的非宿主日志数')
  assert.deepStrictEqual(filtered.runs.map((r) => r.file), ['startup-2026-12-15.log'], '默认窗口只扫宿主日志，不被 maintain-*.log 挤出')
  assert.strictEqual(filtered.verdict, LOG_DOCTOR_VERDICT.HOST_FAILURE)

  const all = diagnoseLogs({ logsDir: dir, limit: 5, allLogs: true, crashDir: path.join(dir, 'no-crash') })
  assert.strictEqual(all.skippedNonHost, 0)
  assert.strictEqual(all.scanned, 5)
})

test('upstream-packages：v0.3.0-rc.4 废弃/移除的 @deepseek-ai/dsh-agent-tool-presentation 已纳入唯一真源', () => {
  assert.strictEqual(RETIRED_PACKAGES.has('@deepseek-ai/dsh-agent-tool-presentation'), true)
  assert.strictEqual(RISKY_IMPORTS.has('@deepseek-ai/dsh-agent-tool-presentation'), true)
})

test('guide-parser：v0.4.0-alpha.1 否定导出句式提取 parentAgentOptionsForDelegation 且不误提泛词与 Cordis 原语', () => {
  const anchors = extractAnchors(
    '`@deepseek-ai/dsh-subagent` no longer exports `parentAgentOptionsForDelegation`. It drops `deprecated` behavior. Calls to `ctx.provide()`, `ctx.inject()`, `ctx.isolate()`, and `ctx.intercept()` now use `:` for associated keys.',
    'Remove the `parentAgentOptionsForDelegation` import and use `resolveChildAgentOptions(parent, requested, childDepth)`.',
  )
  assert.ok(anchors.members.includes('parentAgentOptionsForDelegation'), `应提取 parentAgentOptionsForDelegation，实际：${JSON.stringify(anchors.members)}`)
  assert.ok(!anchors.members.includes('deprecated'), '全小写泛词不应进 members')
  for (const prim of ['ctx.provide', 'ctx.inject', 'ctx.isolate', 'ctx.intercept']) {
    assert.ok(!anchors.members.includes(prim), `Cordis 原语 ${prim} 不应误进 members`)
  }
})
