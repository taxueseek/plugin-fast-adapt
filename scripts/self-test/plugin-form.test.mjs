// 插件形态的激活契约回归（2026-11-07 实录）。
//
// 背景：plugin-fast-adapt 自身带 DSH 原生插件形态（lib/index.js + cordis.patch.yml），
// 但 `inject` 里写了 cordis 旧式 `command` 面，而 DSH 宿主只提供 `commands`。
// 多声明一个不存在的服务不会报错，而是让整个插件静默 pending——真宿主实测：
//   plugin-fast-adapt (plugin-fast-adapt): pending (waiting for service: command)
// 即「插件形态装了但从未激活」。而 quick-smoke 与四维体检当时都判满分，
// 因为它们只验自己声明的东西，从不验「声明的服务宿主是否真的提供」。
//
// 本节把两件事钉住：
//   1. 本仓插件形态的 inject 只含宿主确实提供的服务；
//   2. 声明 inject 前先过一遍宿主服务清单，不再凭印象写。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test, writeTree } from './harness.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

// 宿主 base bundle 的服务 id 清单。取不到时返回 null，用例跳过而不是假通过——
// 清单是外部事实，本机没装宿主就不该假装验过。
function hostServiceIds() {
  const candidates = [
    path.join(
      process.env.DSH_HOST_PATH || '',
      'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml',
    ),
    path.join(
      process.env.HOME || '',
      '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh',
      'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml',
    ),
  ]
  for (const file of candidates) {
    if (!file || !fs.existsSync(file)) continue
    const ids = new Set()
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s+- id:\s*(\S+)\s*$/)
      if (m) ids.add(m[1])
    }
    if (ids.size) return ids
  }
  return null
}

test('插件形态：inject 只声明宿主确实提供的服务（不含 cordis 旧式 command 面）', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8')
  const m = entry.match(/export const inject\s*=\s*\[([^\]]*)\]/)
  assert.ok(m, 'lib/index.js 应导出 inject 数组')
  const declared = [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])
  assert.ok(declared.length > 0, 'inject 不应为空')

  // 硬判据：cordis 旧式 command 面在 DSH 里不存在，写进 inject 就是静默 pending；
  // 可选服务 commands 在 apply 内通过 ctx.get + internal/service 解析，不创建强依赖子 fiber。
  assert.ok(
    !declared.includes('command'),
    `inject 不得含 cordis 旧式 'command' 面（DSH 只提供 'commands'）：${declared.join(', ')}`,
  )
  assert.ok(declared.includes('tools'), '顶层 inject 应声明核心 tools 服务')
  assert.ok(!declared.includes('commands'), '可选服务 commands 不应写进顶层强 inject，否则无 commands 服务时整插件静默 pending')

  // 有宿主清单时逐条核对；没有则只跑上面的硬判据
  const ids = hostServiceIds()
  if (!ids) {
    process.stderr.write('  （跳过：本机未找到宿主 base bundle，无法核对服务清单）\n')
    return
  }
  const unknown = declared.filter((name) => !ids.has(name))
  assert.deepStrictEqual(
    unknown,
    [],
    `inject 声明了宿主不提供的服务：${unknown.join(', ')}（宿主实际提供 ${[...ids].length} 个服务）`,
  )
})

test('插件形态：入口导出面完整且命令注册走可选服务解析', () => {
  const entry = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8')
  for (const name of ['name', 'inject', 'Config', 'apply']) {
    assert.ok(entry.includes(`export const ${name}`) || entry.includes(`export function ${name}`), `应导出 ${name}`)
  }
  assert.ok(entry.includes("ctx.get('commands')"), '命令面应通过 ctx.get 读取当前 commands 服务')
  assert.ok(entry.includes("ctx.on('internal/service'"), '命令面应监听 commands 晚到或替换')
  assert.ok(!entry.includes("ctx.inject(['commands']"), '可选 commands 不得使用强依赖 inject')
  assert.ok(
    !entry.includes('ctx.command('),
    '不应保留 cordis 旧式 ctx.command 调用（DSH 无此面，留着只是死分支）',
  )
})

test('插件形态：commands 缺失时不创建 pending 子 fiber，服务晚到后注册并可清理', async () => {
  const { apply } = await import('../../lib/index.js')
  const registered = []
  const disposed = []
  const events = new Map()
  let injectCalls = 0
  const fakeCtx = {
    provide() {},
    tools: { register() {} },
    get(name) {
      assert.strictEqual(name, 'commands')
      return undefined
    },
    on(name, handler) {
      events.set(name, handler)
      return () => events.delete(name)
    },
    inject() {
      injectCalls += 1
      throw new Error('可选 commands 不得使用强依赖 inject')
    },
  }

  const cleanup = apply(fakeCtx, {})
  assert.strictEqual(injectCalls, 0, '缺少 commands 时不应创建强依赖子 fiber')
  assert.deepStrictEqual(registered, [], '服务未就绪时不应注册命令')

  const commands = {
    register(def) {
      registered.push(def)
      return () => disposed.push(def.name)
    },
  }
  events.get('internal/service')('commands', commands)
  assert.deepStrictEqual(registered.map((item) => item.name), ['fast-adapt', 'fast-audit'])

  cleanup()
  assert.deepStrictEqual(disposed, ['fast-adapt', 'fast-audit'], '插件卸载时应注销已注册命令')
})

test('插件形态：命令清理函数通过 Cordis effect 登记', async () => {
  const { apply } = await import('../../lib/index.js')
  const registered = []
  const disposed = []
  const cleanups = []
  const commands = {
    register(def) {
      registered.push(def)
      return () => disposed.push(def.name)
    },
  }
  const fakeCtx = {
    provide() {},
    tools: { register() {} },
    get(name) {
      assert.strictEqual(name, 'commands')
      return commands
    },
    on() { return () => {} },
    effect(execute) {
      const cleanup = execute()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
    inject() { throw new Error('可选 commands 不得使用强依赖 inject') },
  }

  apply(fakeCtx, {})
  assert.deepStrictEqual(registered.map((item) => item.name), ['fast-adapt', 'fast-audit'])
  assert.strictEqual(cleanups.length, 1, '命令清理函数必须交给 Cordis effect 管理')
  cleanups[0]()
  assert.deepStrictEqual(disposed, ['fast-adapt', 'fast-audit'])
})

test('插件形态：commands 已就绪时注册命令并遵循 dsh-commands 契约', async () => {
  const { apply } = await import('../../lib/index.js')
  const registered = []
  const registeredTools = []
  const commands = {
    register(def) {
      registered.push(def)
      return () => {}
    },
  }
  const fakeCtx = {
    provide() {},
    tools: { register(def) { registeredTools.push(def) } },
    get(name) {
      assert.strictEqual(name, 'commands')
      return commands
    },
    on() { return () => {} },
    inject() { throw new Error('可选 commands 不得使用强依赖 inject') },
  }
  apply(fakeCtx, {})
  assert.deepStrictEqual(
    registeredTools.map((t) => t.name),
    ['dsh_fast_adapt_audit', 'dsh_fast_adapt_doctor', 'dsh_fast_adapt_smoke', 'dsh_fast_adapt_batch', 'dsh_fast_adapt_seams', 'dsh_fast_adapt_gate'],
  )
  assert.deepStrictEqual(registered.map((c) => c.name), ['fast-adapt', 'fast-audit'])
  const prevNoLog = process.env.DSH_PFA_NO_LOG
  process.env.DSH_PFA_NO_LOG = '1'
  try {
    for (const cmd of registered) {
      assert.ok(cmd.definitionId, `${cmd.name} 应声明 definitionId`)
      const res = await cmd.handler({ rawInput: ROOT, attachments: [] })
      assert.strictEqual(res?.kind, 'success')
      assert.strictEqual(typeof res?.text, 'string')
    }
    const fastAdaptCmd = registered.find((c) => c.name === 'fast-adapt')
    const doctorRes = await fastAdaptCmd.handler({ rawInput: `doctor ${ROOT}`, attachments: [] })
    assert.strictEqual(doctorRes?.kind, 'success')
    assert.match(doctorRes.text, /\[Fast-Adapt Doctor\]/)
    // 回归：probeEnvironment 返回 env.activation.verdict，不再读错路径退化成恒定 N/A
    const doctorTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_doctor')
    const doctorData = await doctorTool.execute({ pluginDir: ROOT })
    assert.ok(['OK', 'WARN', 'ERROR'].includes(doctorData.activation), `pluginDir 形态应返回真实 activation 判定，实际：${doctorData.activation}`)
    assert.ok(doctorRes.text.includes(`激活: ${doctorData.activation}`), '命令与工具应返回一致的 activation 判定')
    const smokeRes = await fastAdaptCmd.handler({ rawInput: `smoke ${ROOT}`, attachments: [] })
    assert.strictEqual(smokeRes?.kind, 'success')
    assert.match(smokeRes.text, /\[Fast-Adapt Smoke\]/)
  } finally {
    if (prevNoLog === undefined) delete process.env.DSH_PFA_NO_LOG
    else process.env.DSH_PFA_NO_LOG = prevNoLog
  }
})

test('插件形态：Config.defaultTarget / autoHealDryRun 接线生效，fleet 服务接受目录数组', async () => {
  const { apply } = await import('../../lib/index.js')
  let provided = null
  apply({ provide: (n, s) => { if (n === 'fastAdapt') provided = s }, tools: { register() { return () => {} } }, get() { return null }, on() { return () => {} } }, { defaultTarget: '0.3.0-rc.2', autoHealDryRun: true })
  assert.strictEqual(typeof provided.heal, 'function', '服务应暴露 heal（受 autoHealDryRun 约束）')
  const dir = writeTree({
    'package.json': JSON.stringify({ name: 'config-wire-demo', version: '1.0.0', main: 'index.js', peerDependencies: { '@deepseek-ai/dsh': '^0.1.0' } }),
    'index.js': 'export function apply() {}\n',
  }, 'config-wire')
  const report = provided.audit(dir)
  assert.ok(report.findings.some((f) => /peer 窗口/.test(f.title)), 'defaultTarget 应流入 audit 的 peer 窗口判定')
  const found = provided.fleet([dir])
  assert.ok(Array.isArray(found) && found.includes(dir), 'fleet 服务应接受目录数组并返回发现结果')
  assert.strictEqual(typeof provided.seams, 'function', '服务应暴露 seams')
  assert.strictEqual(typeof provided.gate, 'function', '服务应暴露 gate')
})

test('插件形态：新增 dsh_fast_adapt_seams 与 dsh_fast_adapt_gate 遵循 DSH 0.3 render 契约并真实可用', async () => {
  const { apply } = await import('../../lib/index.js')
  const registeredTools = []
  apply({ provide() {}, tools: { register: (def) => registeredTools.push(def) }, get() { return null }, on() { return () => {} } }, {})
  const seamsTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_seams')
  const gateTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_gate')
  assert.ok(seamsTool && gateTool, '应注册 seams 与 gate 两个工具')
  const seamsBlocks = seamsTool.output.render({ query: 'ctx.tools' }, { query: 'ctx.tools', hostStatus: 'text-present', conclusion: 'ok' })
  assert.ok(Array.isArray(seamsBlocks) && seamsBlocks[0]?.type === 'text' && seamsBlocks[0].text.includes('ctx.tools'))
  const gateOut = await gateTool.execute({ pluginDir: ROOT, skipSmoke: true })
  assert.strictEqual(gateOut.verdict, 'pass', `本仓出生证应 pass，实际：${JSON.stringify(gateOut.hardGates)}`)
  const gateBlocks = gateTool.output.render({ pluginDir: ROOT }, gateOut)
  assert.ok(Array.isArray(gateBlocks) && gateBlocks[0]?.type === 'text' && gateBlocks[0].text.includes('pass'))

  // 验证 /fast-adapt 斜杠命令补齐 seams 与 gate 子命令
  const registeredCmds = []
  apply({
    provide() {}, tools: { register() {} },
    get: () => ({ register: (c) => { registeredCmds.push(c); return () => {} } }),
    on: () => () => {},
  }, {})
  const faCmd = registeredCmds.find((c) => c.name === 'fast-adapt')
  const seamsErr = await faCmd.handler({ rawInput: 'seams' })
  assert.strictEqual(seamsErr.kind, 'error', '缺少查询词应提示用法')
  const gateCmdRes = await faCmd.handler({ rawInput: `gate ${ROOT}` })
  assert.strictEqual(gateCmdRes.kind, 'success', `斜杠命令 /fast-adapt gate 应通过：${JSON.stringify(gateCmdRes)}`)
  assert.match(gateCmdRes.text, /\[Fast-Adapt Gate\].*pass/)
})
