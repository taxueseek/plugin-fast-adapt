// review.test.mjs —— 方案二（Cordis 防御性门禁与 P0/P1 分级）与方案三（紧凑报告与原生插件）自检用例。
// 零外部依赖、零网络。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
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
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'compact-scan-blocker',
      version: '1.0.0',
      main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.1' },
    }),
  )
  // 使用已移除包名触发 code-scan critical 命中（若本机无指南缓存则跳过扫描，不误报）
  fs.writeFileSync(path.join(dir, 'index.js'), "import x from '@deepseek-ai/dsh-nonexistent-removed'\nexport function apply() { return x }\n")

  let stdout = ''
  try {
    stdout = execFileSync(
      process.execPath,
      [path.join(SCRIPTS, 'run.mjs'), dir, '--no-clone', '--no-smoke', '--no-typecheck', '--no-log', '--compact'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
  } catch (err) {
    stdout = err.stdout || ''
  }
  const parsed = JSON.parse(stdout)
  assert.ok(Array.isArray(parsed.blockers), '应输出 blockers 数组')
  // 若指南缓存存在且命中了 critical/high，blockers 里必须有 source === 'scan'
  if (parsed.verdict === 'FAIL') {
    assert.ok(parsed.blockers.some((b) => b.source === 'scan'), 'FAIL 时 blockers 必须包含小写 critical/high 的 scan 命中')
  }
})
