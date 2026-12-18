// review.test.mjs —— 方案二（Cordis 防御性门禁与 P0/P1 分级）与方案三（紧凑报告与原生插件）自检用例。
// 零外部依赖、零网络。

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { checkNodeRuntime, probeEnvironment } from '../env-doctor.mjs'
import { runQuickSmoke } from '../quick-smoke.mjs'
import { CHECK_VERDICT } from '../lib/run-states.mjs'
import { criticalHighCounts } from '../lib/scanner.mjs'
import * as nativePlugin from '../../lib/index.js'

const SCRIPTS = path.resolve(import.meta.dirname, '..')

test('audit：核心 peer 依赖写在 dependencies 报 P0 阻断', () => {
  const dir = tmpPluginDir('peer-pollute')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'polluted-plugin',
      version: '1.0.0',
      main: 'index.js',
      dependencies: {
        cordis: '^4.0.0',
        '@deepseek-ai/dsh': '^0.2.1',
      },
    }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const report = auditPlugin(dir)
  const finding = report.findings.find((f) => f.title.includes('核心 Peer 依赖被错误声明'))
  assert.ok(finding, '应命中 peer 依赖错误声明警告')
  assert.strictEqual(finding.priority, 'P0')
  assert.strictEqual(finding.severity, 'HIGH')
  assert.ok(!finding.detail.includes('类型断言失效'), '不应再沿用已过时的「类型断言失效」文案')
  assert.ok(report.priorityCounts.P0 >= 1, 'P0 计数应至少为 1')
  assert.ok(report.scores.resilience <= 80, '扣减 resilience 分数')

  // 对照面：仅声明 @deepseek-ai/schemastery 时应降为 P1 契约建议，不误报 P0 或类型断言失效
  const schemDir = tmpPluginDir('peer-schemastery-only')
  fs.writeFileSync(
    path.join(schemDir, 'package.json'),
    JSON.stringify({
      name: 'schemastery-plugin',
      version: '1.0.0',
      main: 'index.js',
      dependencies: { '@deepseek-ai/schemastery': '^3.18.1' },
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.2' },
    }),
  )
  fs.writeFileSync(path.join(schemDir, 'index.js'), 'export function apply() {}')
  const schemReport = auditPlugin(schemDir)
  assert.strictEqual(schemReport.priorityCounts.P0, 0, '仅 dependencies 含 @deepseek-ai/schemastery 不应触发 P0')
  const schemFinding = schemReport.findings.find((f) => f.title.includes('@deepseek-ai/schemastery'))
  assert.ok(schemFinding, '应给出 @deepseek-ai/schemastery 迁移至 peerDependencies 的 P1 建议')
  assert.strictEqual(schemFinding.priority, 'P1')
  assert.ok(!schemFinding.detail.includes('类型断言失效'), 'P1 建议也不应写类型断言失效')
})

test('audit：顶层单例可变状态识别报 P2', () => {
  const dir = tmpPluginDir('top-state')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-plugin-state',
      version: '1.0.0',
      main: 'index.js',
      dsh: {},
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.1' },
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `let sessionStore = new Map()
export function apply(ctx) {
  ctx.on('ready', () => {})
}
`,
  )

  const report = auditPlugin(dir)
  const finding = report.findings.find((f) => f.title.includes('模块顶层单例状态'))
  assert.ok(finding, '应命中顶层单例状态检查')
  assert.strictEqual(finding.priority, 'P2')
  assert.ok(report.priorityCounts.P2 >= 1, 'P2 计数应至少为 1')
  assert.ok(!report.findings.some((f) => f.title.includes('事件监听或定时器未绑定清理逻辑')), 'ctx.on 是 Cordis 自动托管监听，不应报维度 4 泄漏')

  // 维度 4 收窄双向验证：ctx.on / req.on / 独立 bin CLI 不误报；插件正文 process.on 与裸 setInterval 仍报 P1
  const cleanDir = tmpPluginDir('lifecycle-clean-plugin')
  fs.writeFileSync(
    path.join(cleanDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-plugin-clean-lifecycle',
      version: '1.0.0',
      main: 'lib/index.js',
      bin: { 'clean-cli': 'bin/cli.mjs' },
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.2' },
    }),
  )
  fs.mkdirSync(path.join(cleanDir, 'lib'), { recursive: true })
  fs.mkdirSync(path.join(cleanDir, 'bin'), { recursive: true })
  fs.writeFileSync(
    path.join(cleanDir, 'lib/index.js'),
    `export function apply(ctx) { ctx.on('ready', () => {}) }
export function readBody(req) {
  req.on('data', () => {})
  req.on('end', () => {})
}`,
  )
  fs.writeFileSync(path.join(cleanDir, 'bin/cli.mjs'), "#!/usr/bin/env node\nprocess.on('SIGINT', () => process.exit(0))\n")
  const cleanReport = auditPlugin(cleanDir)
  assert.ok(!cleanReport.findings.some((f) => f.title.includes('事件监听或定时器未绑定清理逻辑') || f.rule === 'lifecycle-unpaired-resource'), '受管监听、短流 req.on 与独立 CLI 脚本不应触发 P1 泄漏')

  const leakDir = tmpPluginDir('lifecycle-real-leak')
  fs.writeFileSync(
    path.join(leakDir, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-real-leak', version: '1.0.0', main: 'index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.2.2' } }),
  )
  fs.writeFileSync(path.join(leakDir, 'index.js'), "export function apply() { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000) }\n")
  const leakReport = auditPlugin(leakDir)
  const leakDim4 = leakReport.findings.find((f) => f.title.includes('事件监听或定时器未绑定清理逻辑'))
  assert.ok(leakDim4 && leakDim4.priority === 'P1', '插件正文的 process.on 与裸 setInterval 仍应报维度 4 P1')
})

test('audit --compact：支持轻量紧凑 JSON 输出', () => {
  const dir = tmpPluginDir('compact-audit')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'compact-plugin', version: '1.0.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const stdout = execFileSync(
    process.execPath,
    [path.join(SCRIPTS, 'plugin-audit.mjs'), dir, '--compact'],
    { encoding: 'utf8' },
  )
  const parsed = JSON.parse(stdout)
  assert.strictEqual(parsed.plugin, 'compact-plugin@1.0.0')
  assert.ok(parsed.priorityCounts, '输出应包含 priorityCounts')
  assert.ok(Array.isArray(parsed.blockers), '输出应包含 blockers 数组')
})

test('run --compact：支持子 Agent 紧凑摘要输出', () => {
  const dir = tmpPluginDir('compact-run')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'compact-run-plugin', version: '1.0.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const stdout = execFileSync(
    process.execPath,
    [path.join(SCRIPTS, 'run.mjs'), dir, '--offline', '--no-clone', '--no-log', '--compact'],
    { encoding: 'utf8' },
  )
  const parsed = JSON.parse(stdout)
  assert.strictEqual(parsed.plugin, 'compact-run-plugin@1.0.0')
  assert.ok(parsed.priorityCounts, '应包含 priorityCounts')
  assert.ok(Array.isArray(parsed.blockers), '应包含 blockers 数组')
  assert.ok(parsed.smoke, '应包含冒烟结论')
})

test('扫描计数：同一文件位置的重复指南命中只计一个位置', () => {
  const findings = [
    { severity: 'high', file: 'a.ts', line: 1, symbol: 'ctx.emit' },
    { severity: 'high', file: 'a.ts', line: 1, symbol: 'ctx.emit' },
    { severity: 'high', file: 'a.ts', line: 2, symbol: 'ctx.emit' },
    { severity: 'critical', file: 'b.ts', line: 3, symbol: 'x' },
    { severity: 'medium', file: 'a.ts', line: 9, symbol: 'y' },
  ]
  assert.deepStrictEqual(criticalHighCounts(findings), { unique: 3, entries: 4 })
})

// --compact 的 stdout 必须是纯 JSON：账本直通/版本跃迁/帮助文本一旦走 stdout，
// 子 Agent 的 JSON.parse 直接崩，紧凑模式等于废掉。
test('run --compact：账本直通提示不污染 stdout', () => {
  const dir = tmpPluginDir('compact-ledger')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'compact-ledger-plugin', version: '1.0.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  // 先跑一次正常模式，写入成功运行日志
  execFileSync(
    process.execPath,
    [path.join(SCRIPTS, 'run.mjs'), dir, '--offline', '--no-clone', '--no-log'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  // 再跑一次带 --compact，命中账本直通
  const stdout = execFileSync(
    process.execPath,
    [path.join(SCRIPTS, 'run.mjs'), dir, '--offline', '--no-clone', '--no-log', '--compact'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const parsed = JSON.parse(stdout)
  assert.strictEqual(parsed.plugin, 'compact-ledger-plugin@1.0.0')
  assert.ok(parsed.verdict === 'PASS' || parsed.verdict === 'FAIL', '应有 verdict 字段')
})

test('run 默认模式：账本直通与版本跃迁都不污染 stdout', () => {
  const dir = tmpPluginDir('default-stdout-plugin')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'default-stdout-plugin', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
  const hostVersion = probeEnvironment(dir).globalDsh?.version
  if (!hostVersion) return process.stderr.write('  （跳过：本机未装 DSH 宿主）\n')
  const toolVersion = JSON.parse(fs.readFileSync(path.join(SCRIPTS, '..', 'package.json'), 'utf8')).version
  const runsDir = tmpPluginDir('default-stdout-runs')
  const record = (host) => ({
    file: 'synthetic.json', time: new Date(Date.now() + 60_000).toISOString(), kind: 'run',
    plugin: 'default-stdout-plugin', pluginVersion: '1.0.0', hostVersion: host, toolVersion,
    phases: { scan: 'ok', smoke: 'ok', typecheck: 'skipped', realSmoke: null },
    findings: 0, criticalOrHigh: 0, auditScore: 100, smoke: true, typecheck: 'skipped',
  })
  const run = (host) => {
    fs.writeFileSync(path.join(runsDir, 'index.jsonl'), `${JSON.stringify(record(host))}\n`)
    return spawnSync(process.execPath, [path.join(SCRIPTS, 'run.mjs'), dir, '--offline', '--no-clone', '--no-log'], {
      encoding: 'utf8', env: { ...process.env, DSH_PFA_RUNS_DIR: runsDir },
    })
  }
  const fast = run(hostVersion)
  assert.strictEqual(JSON.parse(fast.stdout).fastPass, true, '账本直通应输出纯 JSON')
  const jump = run('0.0.0')
  assert.doesNotThrow(() => JSON.parse(jump.stdout), '版本跃迁时 stdout 仍应是纯 JSON')
  assert.ok(String(jump.stderr).includes('版本跃迁'), '版本跃迁提示应走 stderr')
})

test('原生 DSH 插件入口：lib/index.js 服务契约成立', () => {
  assert.strictEqual(nativePlugin.name, 'plugin-fast-adapt')
  assert.ok(nativePlugin.Config, '声明 Config Schema')

  let providedService = null
  const mockCtx = {
    provide: (name, s) => {
      if (name === 'fastAdapt') providedService = s
    },
    tools: { register: () => {} },
    command: () => ({ action: () => {} }),
  }
  nativePlugin.apply(mockCtx)
  assert.ok(providedService, '应提供 fastAdapt 服务')
  assert.strictEqual(typeof providedService.audit, 'function')
  assert.strictEqual(typeof providedService.doctor, 'function')
  assert.strictEqual(typeof providedService.smoke, 'function')
  assert.strictEqual(typeof providedService.fleet, 'function')
})

test('audit：postinstall 钩子报 P1 供应链风险', () => {
  const dir = tmpPluginDir('hook-plugin')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'dsh-plugin-hook',
      version: '1.0.0',
      main: 'index.js',
      dsh: {},
      scripts: { postinstall: 'node setup.js' },
    }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const report = auditPlugin(dir)
  const finding = report.findings.find((f) => f.title.includes('安装脚本钩子'))
  assert.ok(finding, '应命中 postinstall 供应链风险')
  assert.strictEqual(finding.priority, 'P1')
  assert.ok(report.scores.resilience <= 90)
})

test('audit：cordis.patch.yml 的 !!js 上下文与注释边界精确分级', () => {
  // 1. 合法用法：注释、config 子树环境变量、带引号 disabled 表达式 → 零报警
  const safeDir = tmpPluginDir('js-patch-safe')
  fs.writeFileSync(
    path.join(safeDir, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-patch-safe', version: '1.0.0', main: 'index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.2.2' } }),
  )
  fs.writeFileSync(path.join(safeDir, 'index.js'), 'export function apply() {}')
  fs.writeFileSync(
    path.join(safeDir, 'cordis.patch.yml'),
    [
      '# authorization: !!js process.env.DOCS_TOKEN',
      '- insert:',
      '    - id: test-safe',
      "      name: 'dsh-plugin-patch-safe'",
      '      disabled: !!js "ctx.get(\'profileContext\')?.name !== \'desktop\'"',
      '      config:',
      '        token: !!js "process.env.TOKEN"',
    ].join('\n'),
  )
  const safeReport = auditPlugin(safeDir)
  assert.strictEqual(safeReport.findings.filter((f) => f.title.includes('!!js')).length, 0, '注释、config 与引号式 disabled 表达式不应误报')

  // 2. disabled 裸布尔字面量 → P1 提示
  const disabledLitDir = tmpPluginDir('js-patch-disabled-literal')
  fs.writeFileSync(
    path.join(disabledLitDir, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-patch-lit', version: '1.0.0', main: 'index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.2.2' } }),
  )
  fs.writeFileSync(path.join(disabledLitDir, 'index.js'), 'export function apply() {}')
  fs.writeFileSync(path.join(disabledLitDir, 'cordis.patch.yml'), '- insert:\n    - id: test\n      disabled: !!js true\n')
  const litReport = auditPlugin(disabledLitDir)
  const litFinding = litReport.findings.find((f) => f.title.includes('非表达式的 !!js 字面量'))
  assert.ok(litFinding, 'disabled: !!js true 应命中 P1 提示')
  assert.strictEqual(litFinding.priority, 'P1')

  // 3. 元数据键（id/name/inject 等）含 !!js → P0 阻断
  const badMetaDir = tmpPluginDir('js-patch-plugin')
  fs.writeFileSync(
    path.join(badMetaDir, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-patch', version: '1.0.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(badMetaDir, 'index.js'), 'export function apply() {}')
  fs.writeFileSync(path.join(badMetaDir, 'cordis.patch.yml'), "- insert:\n    - id: test\n      name: !!js \"'dyn'\"\n      inject:\n        - !!js \"'tools'\"\n")

  const badReport = auditPlugin(badMetaDir)
  const finding = badReport.findings.find((f) => f.title.includes('!!js 动态配置表达式'))
  assert.ok(finding, '元数据键含 !!js 应命中 P0 阻断')
  assert.strictEqual(finding.priority, 'P0')
  assert.ok(badReport.scores.resilience <= 80)
})

test('run-log --pr-draft：脱敏输出 doc-gap 与 package.json 建议', async () => {
  const { formatPrDraft } = await import('../run-log.mjs')
  const os = await import('node:os')
  const fakeHome = os.default.homedir()
  const md = formatPrDraft({
    plugin: { name: 'dsh-demo', version: '1.0.0', dir: path.join(fakeHome, 'src', 'dsh-demo') },
    host: { version: '0.2.2-rc.5' },
    window: { local: '0.2.2-rc.1', target: '0.2.2-rc.5' },
    tool: { version: '0.4.2' },
    scan: {
      docGapSymbols: ['@deepseek-ai/dsh-old'],
      findings: [{ severity: 'critical', symbol: '@deepseek-ai/dsh-old', message: `Found in ${fakeHome}/src/dsh-demo/index.js` }],
    },
    audit: {
      overallScore: 95,
      peerPatch: [{ package: '@deepseek-ai/dsh', from: '^0.2.1', to: '^0.2.2-rc.5' }],
      compatPatch: [{ field: 'dsh.compatibility.dsh', from: '^0.2.1', to: '^0.2.1 || ^0.2.2-rc.5' }],
    },
  })
  assert.ok(md.includes('doc-gap'), '应列出上游文档缺口')
  assert.ok(md.includes('@deepseek-ai/dsh-old'), '应包含缺失符号')
  assert.ok(md.includes('dsh.compatibility.dsh'), '应包含 compatPatch 建议')
  assert.ok(!md.includes(fakeHome), 'PR 草稿必须脱敏本机 home 路径')
})

test('run --compact：包含小写 critical/high 的 code-scan 阻断项', () => {
  const dir = tmpPluginDir('compact-scan-blocker')
  const cacheDir = tmpPluginDir('compact-scan-cache')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'compact-scan-blocker',
      version: '1.0.0',
      main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.1' },
    }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), "import x from '@deepseek-ai/dsh-nonexistent-removed'\nexport function apply() { return x }\n")
  // 预置本地分支快照与缓存元数据，零外网且必出 deterministic critical scan 命中
  const snapDir = path.join(cacheDir, 'harness-guides-branch', 'docs', 'upgrade-guide', 'v0.2.2', 'removed')
  fs.mkdirSync(snapDir, { recursive: true })
  fs.writeFileSync(path.join(snapDir, 'guide.md'), '# Breaking\n\n## Change\n\nRemoved `@deepseek-ai/dsh-nonexistent-removed`.\n')
  fs.writeFileSync(path.join(cacheDir, 'harness-guides-branch', '.pfa-snapshot.json'), JSON.stringify({ commit: 'test', fetchedAt: Date.now(), branch: 'master' }))
  fs.writeFileSync(path.join(cacheDir, 'npm-metadata.json'), JSON.stringify({ fetchedAt: Date.now(), data: { 'dist-tags': { latest: '0.2.2' } } }))

  let stdout = ''
  try {
    stdout = execFileSync(
      process.execPath,
      [path.join(SCRIPTS, 'run.mjs'), dir, '--target', '0.2.2', '--no-clone', '--no-smoke', '--no-typecheck', '--no-log', '--compact'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DSH_PFA_CACHE_DIR: cacheDir } },
    )
  } catch (err) {
    stdout = err.stdout || ''
  }
  const parsed = JSON.parse(stdout)
  assert.ok(Array.isArray(parsed.blockers), '应输出 blockers 数组')
  assert.strictEqual(parsed.verdict, 'FAIL', '命中已移除包时 compact verdict 必须为 FAIL')
  assert.ok(parsed.blockers.some((b) => b.source === 'scan'), 'FAIL 时 blockers 必须包含小写 critical/high 的 scan 命中')
})

test('env-doctor：checkNodeRuntime 只按宿主 engines.node 校验', () => {
  const host = { version: '9.9.9', location: null }
  const capabilities = { nodeRange: '^24.22.3 || >=26.13.1' }
  assert.strictEqual(checkNodeRuntime(host, 'v24.22.3', capabilities).verdict, CHECK_VERDICT.PASS)
  assert.strictEqual(checkNodeRuntime(host, 'v26.13.1', capabilities).verdict, CHECK_VERDICT.PASS)
  assert.strictEqual(checkNodeRuntime(host, 'v24.9.0', capabilities).verdict, CHECK_VERDICT.FAIL)
  assert.strictEqual(checkNodeRuntime(host, 'v26.12.0', capabilities).verdict, CHECK_VERDICT.FAIL)
  assert.strictEqual(checkNodeRuntime(host, 'v22.14.0', capabilities).verdict, CHECK_VERDICT.FAIL)
  assert.strictEqual(checkNodeRuntime(host, 'v26.13.1').verdict, CHECK_VERDICT.UNKNOWN)
})

test('audit：v0.2.3-alpha.2+ 客户端 React 19 运行时核查', () => {
  // 1. dependencies 绑定 React 18 → HIGH
  const dirBundled = tmpPluginDir('react18-bundled')
  fs.writeFileSync(
    path.join(dirBundled, 'package.json'),
    JSON.stringify({
      name: 'client-react18-bundled',
      version: '1.0.0',
      main: 'index.js',
      dependencies: { react: '^18.3.1' },
    }),
  )
  fs.writeFileSync(path.join(dirBundled, 'index.js'), 'export function apply() {}')
  const r1 = auditPlugin(dirBundled, { targetVersion: '9.9.9', capabilities: { reactMajor: 19, reactRange: '^19.3.1' } })
  assert.ok(
    r1.findings.some((f) => f.severity === 'HIGH' && f.title.includes('非 React 19')),
    'dependencies 绑定 React 18 时应报 HIGH',
  )

  // 2. peerDependencies / devDependencies 锁定 React 18 → MEDIUM
  const dirPeer = tmpPluginDir('react18-peer')
  fs.writeFileSync(
    path.join(dirPeer, 'package.json'),
    JSON.stringify({
      name: 'client-react18-peer',
      version: '1.0.0',
      main: 'index.js',
      peerDependencies: { react: '^18.2.0', 'react-dom': '^18.2.0' },
      devDependencies: { '@types/react': '^18.3.0' },
    }),
  )
  fs.writeFileSync(path.join(dirPeer, 'index.js'), 'export function apply() {}')
  const r2 = auditPlugin(dirPeer, { targetVersion: '9.9.9', capabilities: { reactMajor: 19, reactRange: '^19.3.1' } })
  assert.ok(
    r2.findings.some((f) => f.severity === 'MEDIUM' && f.title.includes('未覆盖 React 19')),
    'peerDependencies / devDependencies 锁定 React 18 时应报 MEDIUM',
  )
  // 旧目标版本（0.2.2-rc.5）不触发 React 19 告警
  const rOld = auditPlugin(dirPeer, { targetVersion: '0.1.0', capabilities: { reactMajor: 18, reactRange: '^18.2.0' } })
  assert.ok(!rOld.findings.some((f) => f.title.includes('React 19')), '旧宿主目标不应误报 React 19')

  // 3. 已升级 React 19 → 干净
  const dir19 = tmpPluginDir('react19-ok')
  fs.writeFileSync(
    path.join(dir19, 'package.json'),
    JSON.stringify({
      name: 'client-react19-ok',
      version: '1.0.0',
      main: 'index.js',
      peerDependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
      devDependencies: { '@types/react': '~19.3', '@types/react-dom': '~19.3' },
    }),
  )
  fs.writeFileSync(path.join(dir19, 'index.js'), 'export function apply() {}')
  const r3 = auditPlugin(dir19, { targetVersion: '9.9.9', capabilities: { reactMajor: 19, reactRange: '^19.3.1' } })
  assert.ok(!r3.findings.some((f) => f.title.includes('React 19')), 'React 19 声明应通过核查')
})

test('audit：dsh-client-store 静态链接模块不按 Node 包缺失误报', () => {
  const dir = tmpPluginDir('client-store-static')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'client-store-static-demo',
    version: '1.0.0',
    main: 'index.js',
    dsh: { client: { platform: 'web' } },
  }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
  fs.writeFileSync(path.join(dir, 'client.js'), "import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'\nexport { createSnapshotStore }\n")

  const report = auditPlugin(dir, {
    targetVersion: '0.2.2-rc.5',
    hostInfo: {
      version: '0.2.2-rc.5',
      location: tmpPluginDir('client-store-static-host'),
      asarPackages: new Set(['@deepseek-ai/dsh-base']),
    },
    capabilities: { clientStaticModules: new Set(['@deepseek-ai/dsh-client-store']) },
  })
  assert.ok(
    !report.findings.some((finding) => finding.title.includes('@deepseek-ai/dsh-client-store')),
    `dsh-client-store 由浏览器模块表静态提供，不应报物理缺失：${JSON.stringify(report.findings)}`,
  )
})

test('quick-smoke：支持 v0.2.3-alpha.2 ToolRegistry 新契约方法（getAll / include / setRoot / restrict）', async () => {
  const dir = tmpPluginDir('tool-registry-smoke')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'tool-registry-smoke',
      version: '1.0.0',
      type: 'module',
      main: 'index.js',
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    [
      "export const name = 'tool-registry-smoke'",
      "export const inject = ['tools']",
      'export function apply(ctx) {',
      "  const dispose = ctx.tools.register({ name: 'demo_tool', description: 'demo', parameters: { type: 'object' }, execute: async () => ({}) })",
      "  ctx.tools.include({ getAll: () => [{ name: 'included_tool', description: 'inc', parameters: { type: 'object' }, execute: async () => ({}) }] })",
      "  if (ctx.tools.getAll().length !== 2) throw new Error('getAll count mismatch')",
      '  ctx.tools.restrict({ deny: [] })',
      "  if (typeof dispose !== 'function') throw new Error('register must return dispose')",
      '}',
    ].join('\n'),
  )
  const res = await runQuickSmoke(dir)
  assert.strictEqual(res.success, true, `冒烟应通过，实得: ${res.error}`)
  assert.strictEqual(res.registeredTools.length, 2, '应记录 register 与 include 合并后的 2 个工具')
})

test('audit：cordis.patch.yml 读不到时披露 unreadablePatch 且不扣分、不报禁止表达式（2026-12-18 四态收口残留）', () => {
  const dir = tmpPluginDir('patch-unreadable')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'patch-unreadable', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "patch-unreadable"\nexport function apply() {}\n')
  // 补丁是目录：readFileSync 必抛 EISDIR。旧实现 catch {} 吞掉当干净，分数虚高。
  fs.mkdirSync(path.join(dir, 'cordis.patch.yml'))
  const report = auditPlugin(dir)
  assert.ok(report.unreadablePatch, '读不到补丁必须披露')
  assert.strictEqual(report.unreadablePatch.file, 'cordis.patch.yml')
  assert.ok(report.unreadablePatch.error, '披露要带错误码')
  assert.ok(!report.findings.some((f) => f.title.includes('禁止的 !!js')), '没核查不能报成无命中')
  assert.strictEqual(report.scores.resilience, 100, '没核查不扣分——扣分的前提是查到了问题')
})

test('audit：补丁可读且干净时不带 unreadablePatch（成功路径形状不变）', () => {
  const dir = tmpPluginDir('patch-clean')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'patch-clean', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "patch-clean"\nexport function apply() {}\n')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), '- patch-clean:\n    config:\n      greeting: hello\n')
  const report = auditPlugin(dir)
  assert.ok(!('unreadablePatch' in report), '干净路径不应多出披露字段')
  assert.ok(!report.findings.some((f) => f.title.includes('禁止的 !!js')))
})
