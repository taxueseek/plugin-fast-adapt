// DSH 0.3.0-rc.1 环境适配与本地运行日志回归测试（MECE 四轴覆盖）。
// 覆盖：log-doctor（skipping profile bundle / 最新一次启动切片 / .pnpm 去重）、
// run-log doctor（四通道交叉核对）、fleet-sweep（skippedBundles 升级 BROKEN）、
// env-doctor（YAML 行内注释防伪插件 # / desktop 覆盖层按 APP 宿主版本比对）、
// upstream-packages（v0.3.0-alpha.1 移除的 dsh-client-ui-rewind）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from './harness.mjs'
import { diagnoseLogs, parseInactiveEntries, parseSkippedBundles, sliceLatestBoot } from '../log-doctor.mjs'
import { correlateRuns } from '../run-log.mjs'
import { inspectPluginItem } from '../fleet-sweep.mjs'
import { parsePatchEntries, scanOverlay } from '../env-doctor.mjs'
import { RETIRED_PACKAGES, RISKY_IMPORTS } from '../lib/upstream-packages.mjs'
import { writeRunLog, RUN_KIND } from '../lib/runlog.mjs'
import { CORRELATE_VERDICT, HEALTH_STATUS, LIFECYCLE_STATE, LOG_DOCTOR_VERDICT } from '../lib/run-states.mjs'

function mkTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `pfa-030-${tag}-`))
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
