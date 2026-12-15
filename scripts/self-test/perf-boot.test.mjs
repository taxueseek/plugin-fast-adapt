// 方案 B 性能与首帧启动体检回归用例：
// 1. 4 条 DSH 客户端首帧装载静态规则（immediately、重型 UI inject、顶层 RPC inject、启动期 eager HTTP import）
// 2. quick-smoke 实测 importMs / applyMs 与 engine.mjs 慢启动 P1 判定
// 3. fleet-sweep 输出 performanceRanking

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir, trackTmpDir } from './harness.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { runQuickSmoke, SLOW_APPLY_MS } from '../quick-smoke.mjs'
import { analyzePlugin } from '../lib/engine.mjs'
import { inspectPlugin } from '../fleet-sweep.mjs'

function makePlugin(name, { pkg, files = {} }) {
  const dir = tmpPluginDir(name)
  trackTmpDir(dir)
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8')
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  return dir
}

test('audit 性能：慢侧栏插件命中 4 条客户端首帧装载 P1 规则', () => {
  const dir = makePlugin('slow-sidebar', {
    pkg: {
      name: 'demo-slow-sidebar',
      version: '0.1.0',
      type: 'module',
      main: './index.js',
      exports: { '.': './index.js', './client': './client.js' },
      dsh: {
        client: {
          platform: 'web',
          inject: ['@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-conversation'],
        },
      },
    },
    files: {
      'index.js': 'export const name = "demo"\nexport function apply() {}\n',
      'client.js': [
        'const inject = ["slots", "configForms", "remote", "remote.credentials"]',
        'export function apply(ctx) {',
        '  ctx.effect(() => { import("/demo/workbench.js") })',
        '}',
        'export { inject }',
      ].join('\n'),
      'workbench-client.js': [
        'export function mount(ctx) {',
        '  ctx.slots.register({ name: "sidebar.panellist", id: "demo" }, () => null)',
        '}',
      ].join('\n'),
    },
  })
  const report = auditPlugin(dir, { hostInfo: null, hostLibText: null, capabilities: null })
  const rules = new Set(report.findings.filter((f) => f.dimension === 'performance').map((f) => f.rule))
  assert.ok(rules.has('client-boot-missing-immediately'), '缺少 immediately: true 应命中')
  assert.ok(rules.has('client-boot-blocking-ui-inject'), '重型 UI inject 应命中')
  assert.ok(rules.has('client-boot-rpc-blocks-sidebar'), '顶层 RPC inject 应命中')
  assert.ok(rules.has('client-boot-eager-import'), '入口启动期网络 import() 延迟挂侧栏应命中')
  assert.ok(report.scores.performance <= 60, `4 条 P1 应扣到 60，实际 ${report.scores.performance}`)
})

test('audit 性能：首帧秒显侧栏插件（immediately + slots-only + 同步注册）0 误报', () => {
  const dir = makePlugin('fast-sidebar', {
    pkg: {
      name: 'demo-fast-sidebar',
      version: '0.1.0',
      type: 'module',
      main: './index.js',
      exports: { '.': './index.js', './client': './client.js' },
      dsh: { client: { platform: 'web', immediately: true } },
    },
    files: {
      'index.js': 'export const name = "demo"\nexport function apply() {}\n',
      'client.js': [
        'const inject = ["slots"]',
        'export function apply(ctx) {',
        '  ctx.slots.register({ name: "sidebar.panellist", id: "demo" }, () => null)',
        '  ctx.inject(["configForms", "remote"], () => {})',
        '  const loadOnClick = () => import("/demo/workbench.js")',
        '  void loadOnClick',
        '}',
        'export { inject }',
      ].join('\n'),
    },
  })
  const report = auditPlugin(dir, { hostInfo: null, hostLibText: null, capabilities: null })
  const perfFindings = report.findings.filter((f) => f.dimension === 'performance')
  assert.deepStrictEqual(perfFindings, [], `优化后的秒显插件不应命中性能告警: ${JSON.stringify(perfFindings)}`)
  assert.strictEqual(report.scores.performance, 100)
})

test('quick-smoke：返回 importMs 与 applyMs 实测耗时', async () => {
  const dir = makePlugin('fast-smoke', {
    pkg: { name: 'demo-fast-smoke', version: '0.1.0', type: 'module', main: './index.js' },
    files: { 'index.js': 'export const name = "demo"\nexport function apply() {}\n' },
  })
  const res = await runQuickSmoke(dir)
  assert.strictEqual(res.success, true)
  assert.strictEqual(typeof res.importMs, 'number')
  assert.strictEqual(typeof res.applyMs, 'number')
  assert.ok(res.importMs >= 0 && res.applyMs >= 0)
})

test('analyzePlugin：applyMs 超阈值触发 smoke-slow-boot P1 性能告警', async () => {
  const sleepMs = SLOW_APPLY_MS + 25
  const dir = makePlugin('slow-apply', {
    pkg: { name: 'demo-slow-apply', version: '0.1.0', type: 'module', main: './index.js' },
    files: {
      'index.js': `export const name = "slow"\nexport async function apply() { await new Promise((r) => setTimeout(r, ${sleepMs})) }\n`,
    },
  })
  const res = await analyzePlugin(dir, { offline: true, skipTypesDiff: true, noSmoke: false })
  assert.strictEqual(res.smokeResult?.success, true)
  assert.ok(res.smokeResult.applyMs > SLOW_APPLY_MS, `预期 applyMs > ${SLOW_APPLY_MS}，实际 ${res.smokeResult.applyMs}`)
  const slowHit = res.auditReport.findings.find((f) => f.rule === 'smoke-slow-boot')
  assert.ok(slowHit, '慢 apply 应产出 smoke-slow-boot 告警')
  assert.strictEqual(slowHit.priority, 'P1')
  assert.strictEqual(slowHit.dimension, 'performance')
})

test('fleet-sweep inspectPlugin：透出 performanceScore 与 perfIssues', () => {
  const dir = makePlugin('fleet-perf', {
    pkg: {
      name: 'demo-fleet-perf',
      version: '0.1.0',
      type: 'module',
      main: './index.js',
      exports: { '.': './index.js', './client': './client.js' },
      dsh: { client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-conversation'] } },
    },
    files: {
      'index.js': 'export const name = "demo"\nexport function apply() {}\n',
      'client.js': 'export function apply(ctx) { ctx.slots.register({ name: "sidebar.panellist", id: "demo" }, () => null) }\n',
    },
  })
  const item = inspectPlugin({ name: 'demo-fleet-perf', dir, platform: 'web', state: 'WORKSPACE', sourceType: 'WORKSPACE' }, { targetVersion: '0.3.0-rc.2' })
  assert.strictEqual(typeof item.performanceScore, 'number')
  assert.ok(item.performanceScore < 100)
  assert.ok(Array.isArray(item.perfIssues) && item.perfIssues.length >= 2)
})
