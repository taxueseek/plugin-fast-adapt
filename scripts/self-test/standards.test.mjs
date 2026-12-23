// standards.test.mjs —— 上游常设规则检出与包面批量修补的自检用例。
//
// 这组用例的重点不是「能抓到」，而是「不误报」：常设规则检测器最容易犯的错
// 是把常量表、注释、字符串里的同名词报成违规，那会让使用者直接不信整个工具。
// 因此每条规则都配一个反面用例（不该命中）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, tmpPluginDir } from './harness.mjs'
import { STANDARDS_RULES, scanStandards, standardsScore, collectEntryExports, findUnpairedLifecycleResources, isTestFile } from '../lib/standards.mjs'
import { planPeerFix, PEER_ONLY_PACKAGES } from '../lib/peer-fix.mjs'
import { prepareLexicalView } from '../lib/scanner.mjs'

function scan(files, pluginDir = '/tmp/fake-plugin') {
  return scanStandards(pluginDir, { files })
}

test('常设规则表：每条都带上游出处与分级', () => {
  assert.ok(STANDARDS_RULES.length >= 4, '规则表至少四条')
  for (const r of STANDARDS_RULES) {
    assert.ok(r.id && r.title && r.rules, `${r.id} 缺字段`)
    assert.ok(r.upstream.startsWith('docs/defensive-patterns/') || r.upstream.startsWith('docs/upgrade-guide/'), `${r.id} 出处必须指向上游常设规则或升级指南原文`)
    assert.ok(['P0', 'P1', 'P2'].includes(r.priority), `${r.id} 分级非法`)
    assert.ok(r.note, `${r.id} 要写明机械判据`)
  }
})

test('规则 top-level-await：只抓缩进为 0 的 await，函数里的不抓', () => {
  const files = [
    {
      file: 'lib/index.js',
      source: [
        "// await shouldNotCount()",
        "const s = 'await alsoNotCount()'",
        'export const name = "x"',
        'export const inject = []',
        'export const Config = {}',
        'export function apply() {',
        '  return Promise.resolve()',
        '}',
        'async function boot() {',
        '  await loadThings()',
        '}',
      ].join('\n'),
    },
  ]
  const r = scan(files)
  assert.strictEqual(r.findings.filter((f) => f.rule === 'top-level-await').length, 0, '函数里的 await 不算顶层')

  const bad = scan([{ file: 'lib/index.js', source: 'export function apply() {}\nawait ready()\n' }])
  assert.strictEqual(bad.findings.filter((f) => f.rule === 'top-level-await').length, 1)
})

test('规则 loader-entry-shape：多出第五个值导出与两种形态混用都要报', () => {
  const base = ['export const name = "x"', 'export const inject = []', 'export const Config = {}', 'export function apply() {}']
  assert.strictEqual(scan([{ file: 'lib/index.js', source: base.join('\n') }]).findings.filter((f) => f.rule === 'loader-entry-shape').length, 0, '四件套齐全应干净')

  const withExtra = scan([{ file: 'lib/index.js', source: [...base, 'export function helperForTests() {}'].join('\n') }])
  const extraHits = withExtra.findings.filter((f) => f.rule === 'loader-entry-shape')
  assert.strictEqual(extraHits.length, 1)
  assert.ok(extraHits[0].evidence.includes('helperForTests'))

  const mixed = scan([{ file: 'lib/index.js', source: [...base, 'export default class WebApp {}'].join('\n') }])
  assert.strictEqual(mixed.findings.filter((f) => f.rule === 'loader-entry-shape').length, 1, '四件套旁加默认导出会让 Loader 丢命名空间')

  // 服务插件形态（只有默认导出）是合法的，不能报
  assert.strictEqual(scan([{ file: 'lib/index.js', source: 'export default class Svc {}\n' }]).findings.filter((f) => f.rule === 'loader-entry-shape').length, 0)

  // export type / interface 是编译期物，不算第五个导出
  const typed = scan([{ file: 'lib/index.js', source: [...base, 'export interface Extra {}', 'export type Alias = string'].join('\n') }])
  assert.strictEqual(typed.findings.filter((f) => f.rule === 'loader-entry-shape').length, 0)

  // export Service / Error / Adapter 类以及 export { type Foo } 豁免不报
  const withService = scan([{ file: 'lib/index.js', source: [...base, 'export class ApiService {}', 'export class RequestError extends Error {}'].join('\n') }])
  assert.strictEqual(withService.findings.filter((f) => f.rule === 'loader-entry-shape').length, 0, 'Service 和 Error 类按上游规范豁免')

  const withInlineType = scan([{ file: 'lib/index.js', source: [...base, 'export { type FooResult, type BarOptions }'].join('\n') }])
  assert.strictEqual(withInlineType.findings.filter((f) => f.rule === 'loader-entry-shape').length, 0, 'export { type Foo } 编译期类型豁免')
})

test('规则 shared-state-no-owner：只抓全局旁路与被导出的模块级可变量', () => {
  const files = [
    {
      file: 'lib/index.js',
      source: [
        'const lookup = new Set(["a"])',
        'const r = Symbol.for("react.element")',
        'let privateFlag = false',
        'export function apply() {',
        '  privateFlag = true',
        '}',
      ].join('\n'),
    },
  ]
  assert.strictEqual(scan(files).findings.filter((f) => f.rule === 'shared-state-no-owner').length, 0, '常量表 / 未导出的模块级 let 都不算')

  const sideChannel = scan([{ file: 'lib/index.js', source: 'globalThis.__dshCache = new Map()\n' }])
  assert.strictEqual(sideChannel.findings.filter((f) => f.rule === 'shared-state-no-owner').length, 1)

  const exportedShared = scan([
    {
      file: 'lib/index.js',
      source: ['export let activeTabId', 'export function apply() {', '  activeTabId = "x"', '}'].join('\n'),
    },
  ])
  assert.strictEqual(exportedShared.findings.filter((f) => f.rule === 'shared-state-no-owner').length, 1, '被导出的模块级可变量是共享状态')

  // 注释里的全局旁路不算
  assert.strictEqual(scan([{ file: 'lib/index.js', source: '// globalThis.__x__ = 1\n' }]).findings.filter((f) => f.rule === 'shared-state-no-owner').length, 0)
})

test('规则 cross-package-relative-import：只报跑出包根的相对路径与绝对路径', () => {
  const inside = scan([{ file: 'lib/index.js', source: "import { a } from '../src/internal/a.js'\n" }])
  assert.strictEqual(inside.findings.filter((f) => f.rule === 'cross-package-relative-import').length, 0, '包内相对路径合法')

  const outside = scan([{ file: 'lib/index.js', source: "import { a } from '../../other-pkg/src/a.js'\n" }])
  assert.strictEqual(outside.findings.filter((f) => f.rule === 'cross-package-relative-import').length, 1)

  const absolute = scan([{ file: 'lib/index.js', source: "import { a } from '/Users/x/packages/util/src/a.js'\n" }])
  assert.strictEqual(absolute.findings.filter((f) => f.rule === 'cross-package-relative-import').length, 1)

  const bare = scan([{ file: 'lib/index.js', source: "import { a } from '@deepseek-ai/dsh-util'\n" }])
  assert.strictEqual(bare.findings.filter((f) => f.rule === 'cross-package-relative-import').length, 0, '包名 import 合法')

  const clientRoute = scan([
    { file: 'dsh/client.js', source: "export const m = () => import('/argo/workbench-client.js')\n" },
    { file: 'dsh/workbench-client.js', source: "import { CSS } from '/argo/workbench-md.js'\nexport const c = CSS\n" },
  ])
  assert.strictEqual(
    clientRoute.findings.filter((f) => f.rule === 'cross-package-relative-import').length,
    0,
    '浏览器客户端 HTTP 静态路由 import 应豁免',
  )

  const clientOsAbs = scan([{ file: 'dsh/client.js', source: "import { x } from '/Users/dev/secret.js'\n" }])
  assert.strictEqual(
    clientOsAbs.findings.filter((f) => f.rule === 'cross-package-relative-import').length,
    1,
    '客户端里的本机文件系统绝对路径仍必报',
  )

  const serverRoute = scan([{ file: 'dsh/index.js', source: "import { x } from '/argo/workbench-md.js'\n" }])
  assert.strictEqual(
    serverRoute.findings.filter((f) => f.rule === 'cross-package-relative-import').length,
    1,
    '非客户端文件里的 / 开头 import 仍必报',
  )
})

test('standardsScore：按分级扣分且不为负', () => {
  assert.strictEqual(standardsScore([]), 100)
  assert.ok(standardsScore([{ severity: 'HIGH' }]) < 100)
  assert.strictEqual(standardsScore(Array.from({ length: 40 }, () => ({ severity: 'HIGH' }))), 0)
})

test('collectEntryExports：识别 export { a as b } 与 export default', () => {
  const src = 'const a = 1\nexport { a as renamed }\nexport default function f() {}\n'
  const { code, mask, lineOf } = prepareLexicalView(src)
  const e = collectEntryExports(code, mask, lineOf)
  assert.deepStrictEqual(e.values.map((v) => v.name), ['renamed'])
  assert.strictEqual(e.hasDefault, true)
})

test('planPeerFix：宿主核心包从 dependencies 搬进 peer/dev，非核心包不动', () => {
  const pkg = {
    dependencies: { '@deepseek-ai/schemastery': '^3.18.1', 'left-pad': '^1.0.0' },
    peerDependencies: { '@deepseek-ai/cordis': '^4.0.2' },
  }
  const plan = planPeerFix(pkg)
  assert.strictEqual(plan.moves.length, 1, `只搬 ${PEER_ONLY_PACKAGES.join('/')}`)
  const next = JSON.parse(plan.files['package.json'])
  assert.strictEqual(next.dependencies['left-pad'], '^1.0.0', '普通依赖不动')
  assert.strictEqual(next.dependencies['@deepseek-ai/schemastery'], undefined)
  assert.strictEqual(next.peerDependencies['@deepseek-ai/schemastery'], '^3.18.1', '范围照搬，不改写')
  assert.strictEqual(next.devDependencies['@deepseek-ai/schemastery'], '^3.18.1', 'devDependencies 保留开发期类型支持')
  assert.strictEqual(next.peerDependencies['@deepseek-ai/cordis'], '^4.0.2', '已声明的 peer 不覆盖')

  // 搬空 dependencies 后不该留空对象
  const emptied = JSON.parse(planPeerFix({ dependencies: { cordis: '^4.0.0' } }).files['package.json'])
  assert.strictEqual(emptied.dependencies, undefined)
  assert.strictEqual(planPeerFix({ dependencies: { 'left-pad': '^1.0.0' } }).moves.length, 0)
})

test('planPeerFix：原对象不被改动（纯函数）', () => {
  const pkg = { dependencies: { schemastery: '^3.18.0' } }
  const snapshot = JSON.stringify(pkg)
  planPeerFix(pkg)
  assert.strictEqual(JSON.stringify(pkg), snapshot, '计划不能改调用方传进来的对象')
})

test('standards-scan：包面只有构建产物时回退到源码根，不因零文件冒充干净', async () => {
  const dir = tmpPluginDir('standards-graph')
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', version: '1.0.0', main: './lib/index.js' }))
  fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export function apply() {}\nawait nope()\n')
  const { readLoadedModuleGraph } = await import('../standards-scan.mjs')
  const graph = readLoadedModuleGraph(dir, JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')))
  assert.ok(graph.files.length >= 1, '有源码时走源码面')
  assert.ok(graph.files.some((f) => f.file === 'src/index.ts'))
  const hits = scanStandards(dir, { files: graph.files }).findings
  assert.strictEqual(hits.filter((f) => f.rule === 'top-level-await').length, 1)

})

test('规则 lifecycle-unpaired-resource：不受管监听与定时器未清理要报警，受管与闭环不误报', () => {
  // 正例 1：使用受管的 ctx.setInterval
  const safeCtxTimer = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.setInterval(() => {}, 1000)',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(safeCtxTimer.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 0, 'ctx.setInterval 是受管资源，不报')

  // 正例 2：原生定时器在 dispose 中清理
  const safeNativeTimer = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  const timer = setInterval(() => {}, 1000)',
        '  ctx.on("dispose", () => {',
        '    clearInterval(timer)',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(safeNativeTimer.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 0, '在 dispose 中清理的不报')

  // 正例 3：注释与字符串里的同名调用
  const decoy = scan([
    {
      file: 'lib/index.js',
      source: [
        '// process.on("exit", () => {})',
        'const str = "setInterval(() => {}, 1000)"',
        'export function apply() {}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(decoy.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 0, '注释和字符串不报')

  // 违规 1：使用原生 setInterval，全模块无 clearInterval 且无 dispose
  const leakedTimer = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  setInterval(() => { console.log("tick") }, 5000)',
        '}',
      ].join('\n'),
    },
  ])
  const timerHits = leakedTimer.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource')
  assert.strictEqual(timerHits.length, 1, '原生 setInterval 未注销应抓到')
  assert.ok(timerHits[0].evidence.includes('setInterval'))

  // 违规 2：使用 process.on，全模块无 process.off 且无 dispose
  const leakedListener = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  process.on("SIGINT", () => { console.log("cleanup") })',
        '}',
      ].join('\n'),
    },
  ])
  const listenerHits = leakedListener.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource')
  assert.strictEqual(listenerHits.length, 1, 'process.on 未注销应抓到')
  assert.ok(listenerHits[0].evidence.includes('process.on'))

  // 正例 4：独立 shebang / bin 脚本（非 main / exports 入口）跳过 Cordis 热重载检查
  const cliStandalone = scanStandards('/tmp/fake-cli-plugin', {
    pkg: { main: 'lib/index.js', bin: { demo: 'bin/cli.mjs' } },
    files: [
      { file: 'lib/index.js', source: 'export function apply() {}' },
      { file: 'bin/cli.mjs', source: 'process.on("SIGINT", () => process.exit(0))' },
      { file: 'scripts/worker.mjs', source: '#!/usr/bin/env node\nprocess.on("SIGTERM", () => process.exit(0))' },
    ],
  })
  assert.strictEqual(cliStandalone.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 0, '独立 bin 与 Node shebang 脚本不误报')

  // 违规 3：插件自身 main 入口即使同时挂在 bin 上，仍受生命周期规则约束
  const mainAlsoBin = scanStandards('/tmp/fake-main-bin-plugin', {
    pkg: { main: 'lib/index.js', bin: { demo: 'lib/index.js' } },
    files: [
      { file: 'lib/index.js', source: 'export function apply() { process.on("SIGINT", () => {}) }' },
    ],
  })
  assert.strictEqual(mainAlsoBin.findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 1, 'main 入口同时挂 bin 时仍应抓到未注销 process.on')
})

test('规则 vendor-rescope-unscoped：未加 @deepseek-ai/ 前缀的裸 vendor 引用要报警，作用域后不误报', () => {
  // 正例：使用加了 scope 的包名
  const safe = scan([
    {
      file: 'lib/index.js',
      source: [
        'import { Context } from "@deepseek-ai/cordis"',
        'import Schema from "@deepseek-ai/schemastery"',
        'declare module "@deepseek-ai/cordis" {}',
        'export function apply(ctx) {}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(safe.findings.filter((f) => f.rule === 'vendor-rescope-unscoped').length, 0, '已加作用域的包名不报')

  // 反例：使用裸 cordis / schemastery
  const leaked = scan([
    {
      file: 'lib/index.js',
      source: [
        'import { Context } from "cordis"',
        'import { Schema } from "schemastery"',
        'declare module "cordis" {}',
        'export function apply(ctx) {}',
      ].join('\n'),
    },
  ])
  const hits = leaked.findings.filter((f) => f.rule === 'vendor-rescope-unscoped')
  assert.strictEqual(hits.length, 3, '3 处裸包引用都要抓到')
})

test('规则 waterfall-missing-next：waterfall 事件漏调 next() 要报警，透传或非 waterfall 不误报', () => {
  // 正例 1：调用了 next()
  const safeWaterfall = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("tools/pre-execute", async (tool, args, next) => {',
        '    console.log("before")',
        '    return await next()',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(safeWaterfall.findings.filter((f) => f.rule === 'waterfall-missing-next').length, 0, '调了 next() 不报')

  // 正例 2：非 waterfall 事件（如 agent/created）不需要 next
  const safeEmit = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("agent/created", (agent) => {',
        '    console.log("created", agent.id)',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(safeEmit.findings.filter((f) => f.rule === 'waterfall-missing-next').length, 0, '非 waterfall 事件不报')

  // 反例：监听了 waterfall 事件但函数体没调 next()
  const brokenWaterfall = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("tools/pre-execute", (tool, args) => {',
        '    console.log("intercepted")',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  const hits = brokenWaterfall.findings.filter((f) => f.rule === 'waterfall-missing-next')
  assert.strictEqual(hits.length, 1, 'waterfall 漏调 next 应报警')
  assert.ok(hits[0].evidence.includes('tools/pre-execute'))
})

test('规则 waterfall-missing-next：作用域按函数体边界取，不按字符窗口（2026-11-06 假阳性回归）', () => {
  // 反例（旧实现误报）：next() 写在监听器函数体第 3300 字符处，仍属该监听器
  const longBody = Array.from({ length: 80 }, (_, i) => `    const pad${i} = '${'x'.repeat(38)}'`).join('\n')
  const farNext = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("llm/stream", function (options, next) {',
        longBody,
        '    return next()',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    farNext.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    0,
    'next() 写在监听器函数体深处也必须算透传——旧实现的 800 字符窗口会把它报成断链',
  )

  // 正例：next() 出现在函数体之外（监听器已闭合）不算透传，仍要报
  const nextOutside = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("tools/execute", async (tool, next) => {',
        '    console.log("intercepted")',
        '  })',
        '  return next()',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    nextOutside.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    1,
    'next() 在监听器函数体外，不能拿来给这个监听器开脱',
  )

  // 正例：花括号不配平（无法定界）时不报，宁少不滥
  const unbalanced = scan([
    {
      file: 'lib/index.js',
      source: ['export function apply(ctx) {', '  ctx.on("tools/execute", (tool, next) => {', '    return 1'].join('\n'),
    },
  ])
  assert.strictEqual(
    unbalanced.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    0,
    '函数体无法定界时放弃判定，不用窗口长度冒充作用域',
  )

  // 正例：第二个实参是具名引用，不是函数字面量，不判
  const namedHandler = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        '  ctx.on("tools/execute", makeHandler())',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    namedHandler.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    0,
    '第二个实参不是函数字面量时不判',
  )
})

test('规则 waterfall-missing-next：只认裸 next(，`.next(` 与 `?.next(` 是别人的同名方法', () => {
  // 反例（真实实录形态）：`?? next()` 是合法透传；集合迭代的 `it.next()` 不是透传
  const ternaryFallback = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        "  ctx.on('tools/pre-execute', (exec, next) => refusal({ toolName: String(exec?.name ?? '') }) ?? next())",
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    ternaryFallback.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    0,
    '`?? next()` 是透传，不能报（dsh-ops 实测命中）',
  )

  const memberNext = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        "  ctx.on('tools/execute', (tool, next) => {",
        '    const it = cache.keys()',
        '    while (!it.next().done) { /* … */ }',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    memberNext.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    1,
    '`it.next()` 是集合迭代，不能拿来给这个监听器开脱',
  )

  // 正例：将 next 作为函数调用实参委托给下游（如 iot.stream(options, next)）属于合法透传
  const delegatedNext = scan([
    {
      file: 'src/index.ts',
      source: [
        'export function apply(ctx) {',
        "  ctx.on('llm/stream', (options, next) => {",
        '    const intent = processSelector.take(options)',
        '    const stream = iot.stream(options, next)',
        '    if (intent === undefined) return stream',
        '    return processSelector.handle(options, () => stream, intent)',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    delegatedNext.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    0,
    '实参委托 helper(options, next) 属于透传，不误报',
  )

  // 反例：注释 fn(next)、赋值 const x = next、嵌套函数形参 (next) => {} 都不能算透传
  const fakeDelegates = scan([
    {
      file: 'lib/index.js',
      source: [
        'export function apply(ctx) {',
        "  ctx.on('tools/execute', (tool, next) => {",
        '    // helper(tool, next)',
        '    const saved = next',
        '    const unused = (next) => 1',
        '    return tool',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    fakeDelegates.findings.filter((f) => f.rule === 'waterfall-missing-next').length,
    1,
    '注释、赋值与嵌套形参里的 next 不能混淆成实参委托',
  )
})

test('llm-message-missing-source：DSH llm.stream 的 assistant/tool 消息缺 source 必命中，已规范化或 UI 对象不误报', () => {
  // 正例 1：多文件拆分的 argo#63 真实形态（workbench.js 拼三元 assistant 历史，workbench-search.js 调 llm.stream 且未补 source）
  const argoBug = scan([
    {
      file: 'dsh/workbench-search.js',
      source: [
        'export async function streamLlmAnswer(ctx, { messages }) {',
        '  const llm = ctx.get("llm")',
        '  return llm.stream({ provider: "deepseek", model: "deepseek-chat", messages })',
        '}',
      ].join('\n'),
    },
    {
      file: 'dsh/workbench.js',
      source: [
        'const messages = history.map(item => ({',
        "  role: item.role === 'assistant' ? 'assistant' : 'user',",
        "  content: [{ type: 'text', text: String(item.text || '') }],",
        '}))',
      ].join('\n'),
    },
  ])
  const hitsBug = argoBug.findings.filter((f) => f.rule === 'llm-message-missing-source')
  assert.strictEqual(hitsBug.length, 1, '缺 source 的三元 assistant 历史消息必须命中（issue #63 形态）')
  assert.strictEqual(hitsBug[0].file, 'dsh/workbench.js')

  // 正例 2：同文件 tool 消息缺 toolCallId / source
  const toolBug = scan([
    {
      file: 'src/index.ts',
      source: [
        'export async function run(ctx) {',
        '  const llm = ctx.get("llm")',
        '  return llm.stream({ provider: "p", model: "m", messages: [{ role: "tool", content: [{ type: "text", text: "ok" }] }] })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    toolBug.findings.filter((f) => f.rule === 'llm-message-missing-source').length,
    1,
    '缺 toolCallId/source 的 tool 消息必须命中',
  )

  // 反例 1：显式提供 source 不误报
  const withSource = scan([
    {
      file: 'src/index.ts',
      source: [
        'export async function run(ctx) {',
        '  return ctx.llm.stream({',
        '    provider: "deepseek", model: "deepseek-chat",',
        '    messages: [{ role: "assistant", source: { kind: "model", provider: "deepseek", model: "deepseek-chat" }, content: [{ type: "text", text: "hi" }] }],',
        '  })',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    withSource.findings.filter((f) => f.rule === 'llm-message-missing-source').length,
    0,
    '已带 source 的 assistant 消息不误报',
  )

  // 反例 2：包内 llm.stream 入口已做统一 source 规范化（argo 修复后形态）不误报
  const normalizedPkg = scan([
    {
      file: 'dsh/workbench-search.js',
      source: [
        'function normalize(messages, sel) {',
        '  return messages.map(m => m.role === "assistant" ? { ...m, source: { kind: "model", provider: sel.provider, model: sel.model } } : m)',
        '}',
        'export function streamLlmAnswer(ctx, opts) {',
        '  return ctx.get("llm").stream({ ...opts, messages: normalize(opts.messages, opts) })',
        '}',
      ].join('\n'),
    },
    {
      file: 'dsh/workbench.js',
      source: [
        'const messages = history.map(item => ({',
        "  role: item.role === 'assistant' ? 'assistant' : 'user',",
        "  content: [{ type: 'text', text: String(item.text || '') }],",
        '}))',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    normalizedPkg.findings.filter((f) => f.rule === 'llm-message-missing-source').length,
    0,
    '包内已在 llm.stream 入口为 assistant 统一补齐 ModelMessageSource 时不误报',
  )

  // 反例 3：前端 UI 状态对象（无 content 字段）与不调用 llm.stream 的日志插件不误报
  const uiAndLog = scan([
    {
      file: 'src/client.js',
      source: 'setTurns([{ role: "assistant", text: "" }])',
    },
    {
      file: 'src/transcript.ts',
      source: 'const x = { role: "assistant", content: [{ type: "text", text: "log" }] }',
    },
  ])
  assert.strictEqual(
    uiAndLog.findings.filter((f) => f.rule === 'llm-message-missing-source').length,
    0,
    '不调用 llm.stream 的插件和 UI 状态对象不误报',
  )
})

test('llm-stream-chunk-field：消费 llm.stream 的 text-delta 错读 .delta 必命中，读 .text 不误报', () => {
  // 正例：dsh-harness-spawn 真实形态（chunk.type === 'text-delta' 却读 chunk.delta）
  const badDelta = scan([
    {
      file: 'src/spawn.ts',
      source: [
        'export async function run(llm) {',
        '  let text = ""',
        '  for await (const chunk of llm.stream({ provider: "p", model: "m", messages: [] })) {',
        "    if (chunk.type === 'text-delta' && typeof chunk.delta === 'string') text += chunk.delta",
        '  }',
        '  return text',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    badDelta.findings.filter((f) => f.rule === 'llm-stream-chunk-field').length,
    1,
    'text-delta 分支错读 chunk.delta 必须命中',
  )

  // 反例：正确读 chunk.text 不误报
  const goodText = scan([
    {
      file: 'src/ok.ts',
      source: [
        'export async function run(llm) {',
        '  let text = ""',
        '  for await (const chunk of llm.stream({ provider: "p", model: "m", messages: [] })) {',
        "    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text",
        '  }',
        '  return text',
        '}',
      ].join('\n'),
    },
  ])
  assert.strictEqual(
    goodText.findings.filter((f) => f.rule === 'llm-stream-chunk-field').length,
    0,
    'text-delta 分支正确读 chunk.text 不误报',
  )
})

test('SKILL.md 规则枚举与 lib/standards.mjs 规则表双向一致（防文档计数漂移）', () => {
  const toolRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const skillMd = fs.readFileSync(path.join(toolRoot, 'SKILL.md'), 'utf8')
  const m = skillMd.match(/机械可判的 (\d+) 条 `standards-scan`（规则 id：([^）]+)）/)
  assert.ok(m, 'SKILL.md 来源表必须带「机械可判的 N 条（规则 id：…）」清单——这是规则计数的唯一权威写法')
  assert.strictEqual(Number(m[1]), STANDARDS_RULES.length, `SKILL.md 写的条数 ${m[1]} 与规则表实际 ${STANDARDS_RULES.length} 条不一致`)
  const docIds = m[2].split('、').map((s) => s.trim()).filter(Boolean).sort()
  const tableIds = STANDARDS_RULES.map((r) => r.id).sort()
  assert.deepStrictEqual(docIds, tableIds, 'SKILL.md 枚举的规则 id 集合与规则表不一致——加删规则必须同步这一行（dbea17d 一笔加三条只写「第 5 条」的教训）')
})

// ---- 2026-12-19 实机误报收口：测试文件、同一状态重复计数、spawn 垫片三处此前无断言覆盖 ----

test('规则不扫测试文件：测试里给全局赋 mock 不算共享状态违规（2026-12-18 dsh-pet 实录）', () => {
  const testFile = {
    file: 'src/client/renderers/live2d/runtime.test.ts',
    source: [
      "describe('ensureLive2dVendor', () => {",
      "  it('short-circuits on the existing global', async () => {",
      '    const vendor = { marker: true }',
      '    window.__dshPetLive2d = vendor',
      '    expect(vendor).toBeTruthy()',
      '  })',
      '})',
    ].join('\n'),
  }
  const prodFile = { file: 'src/client/apply-guard.ts', source: 'export function a() { window.__realLeak = 1 }\n' }
  const hits = scan([testFile, prodFile]).findings.filter((f) => f.rule === 'shared-state-no-owner')
  assert.deepStrictEqual(hits.map((h) => h.file), ['src/client/apply-guard.ts'], `测试文件里的全局 mock 被判了违规：${JSON.stringify(hits.map((h) => [h.file, h.line]))}`)

  for (const f of ['src/a.spec.ts', 'tests/x.ts', 'src/__tests__/y.ts', 'src\\__mocks__\\z.ts', 'lib\\w.test.js']) {
    assert.ok(isTestFile(f), `${f} 应识别为测试文件`)
  }
  for (const f of ['src/contest.ts', 'src/latest/index.ts', 'src/testify.js', 'src/testing/helper.ts']) {
    assert.ok(!isTestFile(f), `${f} 只是名字里带 test 字样，不是测试文件`)
  }
})

test('规则 shared-state-no-owner：同一处共享状态只记一条，其余命中行并进 alsoLines（2026-12-18 task-board 实录）', () => {
  const files = [{
    file: 'src/client/apply-guard.ts',
    source: [
      'declare global { var __dshTaskboardApplied: boolean | undefined }',
      'export function claim(): boolean {',
      '  if (globalThis.__dshTaskboardApplied === true) return false',
      '  globalThis.__dshTaskboardApplied = true',
      '  return true',
      '}',
      'export function release(): void {',
      '  globalThis.__dshTaskboardApplied = undefined',
      '}',
      'export function other() { window.__anotherLeak = 2 }',
    ].join('\n'),
  }]
  const hits = scan(files).findings.filter((f) => f.rule === 'shared-state-no-owner')
  // 一处 globalThis 旁路（3 行命中）加一处 window 旁路：两条，不是四条
  assert.strictEqual(hits.length, 2, `实得 ${JSON.stringify(hits.map((h) => [h.line, h.alsoLines]))}`)
  assert.strictEqual(hits[0].line, 3)
  assert.deepStrictEqual(hits[0].alsoLines, [4, 8])
  assert.strictEqual(hits[1].line, 10)
  assert.strictEqual(hits[1].alsoLines, undefined, '只有一处命中时不带 alsoLines')
})

test('规则 lifecycle-unpaired-resource：标了 separateProcess 的 spawn 垫片不受生命周期配对规则约束', () => {
  const shim = {
    file: 'dist/mcp-sanitize.mjs',
    source: "import { spawn } from 'node:child_process'\nfor (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {})\n",
    separateProcess: true,
  }
  assert.strictEqual(scan([shim]).findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 0, '子进程垫片里的信号处理不是热重载泄漏')
  assert.strictEqual(scan([{ ...shim, separateProcess: false }]).findings.filter((f) => f.rule === 'lifecycle-unpaired-resource').length, 1, '不被 spawn 的同类文件照报（循环里那一处 process.on 调用）')
})

test('standardsScore：LOW 扣分封顶 20 分，HIGH/MEDIUM 仍按实扣除不封顶', () => {
  const manyLow = Array.from({ length: 60 }, (_, i) => ({ severity: 'LOW', title: `extra-${i}` }))
  assert.strictEqual(standardsScore(manyLow), 80, '60 条 LOW 应封顶扣 20 分得 80，不再扣成 0 分')
  const fewLow = Array.from({ length: 3 }, (_, i) => ({ severity: 'LOW', title: `extra-${i}` }))
  assert.strictEqual(standardsScore(fewLow), 88, '3 条 LOW 仍按 4 分/条扣 12 分')
  const mixed = [...manyLow, { severity: 'HIGH', title: 'h1' }, { severity: 'MEDIUM', title: 'm1' }]
  assert.strictEqual(standardsScore(mixed), 57, 'LOW 封顶 20 + HIGH 15 + MEDIUM 8 = 扣 43 分')
})

test('规则 cordis-event-options-boolean：拦截 ctx.on/ctx.once 布尔第三参数，不误报 EventOptions 与注释（v0.4.0-alpha.1）', () => {
  const res = scan([
    {
      file: 'lib/index.js',
      source: [
        "// ctx.on('session/event', listener, true)",
        "const sample = \"ctx.once('x', fn, false)\"",
        "ctx.on('session/event', listener, true)",
        "ctx.once('session/event', listener, false)",
        "ctx.on('session/event', listener, { prepend: true })",
        "ctx.on('session/event', (a) => fn(a, true))",
        "ctx.on('session/event', listener)",
      ].join('\n'),
    },
  ])
  const hits = res.findings.filter((f) => f.rule === 'cordis-event-options-boolean')
  assert.strictEqual(hits.length, 2, `只应命中真实布尔第三参数两处，实际 ${hits.length}`)
  assert.strictEqual(hits[0].line, 3)
  assert.strictEqual(hits[1].line, 4)
  assert.match(hits[0].detail, /\{ prepend: true \}/)
  assert.match(hits[1].detail, /省略/)
})

test('规则 waterfall-missing-next：覆盖 DSH 0.3.0-rc.4 新增的 agent/request-finish 扩展点', () => {
  const res = scan([
    {
      file: 'lib/index.js',
      source: [
        "ctx.on('agent/request-finish', async (ev) => {",
        '  return ev',
        '})',
      ].join('\n'),
    },
  ])
  const hits = res.findings.filter((f) => f.rule === 'waterfall-missing-next')
  assert.strictEqual(hits.length, 1, 'agent/request-finish 缺少 next() 必须命中')
})
