// CLI 子命令路由回归用例：doctor / fleet / check / new 与向后兼容路径转发。
// 纯路由断言 + 真实子进程帮助/版本校验，全程离线。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { SUBCOMMANDS, resolveCliCommand, formatHelp } from '../cli.mjs'
import { diagnoseLogs } from '../log-doctor.mjs'
import { diagnoseActivation } from '../env-doctor.mjs'

const SCRIPTS = path.resolve(import.meta.dirname, '..')
const ROOT = path.resolve(SCRIPTS, '..')
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('cli：四条子命令精准路由并原样透传后续参数', () => {
  assert.deepStrictEqual(resolveCliCommand(['doctor', '--brief']), {
    action: 'run',
    script: 'env-doctor.mjs',
    args: ['--brief'],
  })
  assert.deepStrictEqual(resolveCliCommand(['fleet', '--running', '--json']), {
    action: 'run',
    script: 'fleet-sweep.mjs',
    args: ['--running', '--json'],
  })
  assert.deepStrictEqual(resolveCliCommand(['check', './my-plugin', '--offline']), {
    action: 'run',
    script: 'run.mjs',
    args: ['./my-plugin', '--offline'],
  })
  assert.deepStrictEqual(resolveCliCommand(['fix', './my-plugin', '--apply']), {
    action: 'run',
    script: 'codemod.mjs',
    args: ['./my-plugin', '--apply'],
  })
  assert.deepStrictEqual(resolveCliCommand(['logs', 'doctor']), {
    action: 'run',
    script: 'run-log.mjs',
    args: ['doctor'],
  })
  assert.deepStrictEqual(resolveCliCommand(['new', 'acme/hello', '--form', 'tool']), {
    action: 'run',
    script: 'scaffold.mjs',
    args: ['acme/hello', '--form', 'tool'],
  })
  assert.deepStrictEqual(resolveCliCommand(['seams', 'ctx.tools', '--verify-index']), {
    action: 'run',
    script: 'seams.mjs',
    args: ['ctx.tools', '--verify-index'],
  })
  assert.deepStrictEqual(resolveCliCommand(['gate', './my-plugin', '--skip-smoke']), {
    action: 'run',
    script: 'write-gate.mjs',
    args: ['./my-plugin', '--skip-smoke'],
  })
  assert.deepStrictEqual(resolveCliCommand(['audit', './my-plugin', '--compact']), {
    action: 'run',
    script: 'plugin-audit.mjs',
    args: ['./my-plugin', '--compact'],
  })
  assert.deepStrictEqual(resolveCliCommand(['heal', '--apply']), {
    action: 'run',
    script: 'env-heal.mjs',
    args: ['--apply'],
  })
})

test('cli：子命令自带 --help 时透传给目标脚本，不被顶层截胡', () => {
  assert.deepStrictEqual(resolveCliCommand(['fleet', '--help']), {
    action: 'run',
    script: 'fleet-sweep.mjs',
    args: ['--help'],
  })
  assert.deepStrictEqual(resolveCliCommand(['new', '--help']), {
    action: 'run',
    script: 'scaffold.mjs',
    args: ['--help'],
  })
})

test('cli：直接传插件目录保持向后兼容，转发到 run.mjs', () => {
  assert.deepStrictEqual(resolveCliCommand(['./my-plugin', '--real-smoke']), {
    action: 'run',
    script: 'run.mjs',
    args: ['./my-plugin', '--real-smoke'],
  })
})

test('cli：无参、help、--help、--version 返回对应顶层动作', () => {
  assert.deepStrictEqual(resolveCliCommand([]), { action: 'help' })
  assert.deepStrictEqual(resolveCliCommand(['--help']), { action: 'help' })
  assert.deepStrictEqual(resolveCliCommand(['-h']), { action: 'help' })
  assert.deepStrictEqual(resolveCliCommand(['help']), { action: 'help' })
  assert.deepStrictEqual(resolveCliCommand(['--version']), { action: 'version' })
  assert.deepStrictEqual(resolveCliCommand(['-v']), { action: 'version' })
})

test('cli：每个子命令对应的目标脚本真实存在', () => {
  for (const [cmd, file] of Object.entries(SUBCOMMANDS)) {
    const full = path.join(SCRIPTS, file)
    assert.ok(fs.existsSync(full), `子命令 ${cmd} 指向的脚本不存在：${full}`)
  }
})

test('cli：真实子进程跑 --help 与 --version 输出版本号与全部子命令', () => {
  const help = spawnSync(process.execPath, [path.join(SCRIPTS, 'cli.mjs'), '--help'], { encoding: 'utf8' })
  assert.strictEqual(help.status, 0)
  assert.match(help.stdout, new RegExp(`plugin-fast-adapt v${PKG.version.replaceAll('.', '\\.')}`))
  for (const cmd of ['doctor', 'fleet', 'check', 'audit', 'seams', 'gate', 'fix', 'heal', 'logs', 'new', 'types']) {
    assert.ok(help.stdout.includes(`plugin-fast-adapt ${cmd}`), `--help 应列出 ${cmd}`)
  }

  const ver = spawnSync(process.execPath, [path.join(SCRIPTS, 'cli.mjs'), '--version'], { encoding: 'utf8' })
  assert.strictEqual(ver.status, 0)
  assert.strictEqual(ver.stdout.trim(), `plugin-fast-adapt v${PKG.version}`)
  assert.ok(formatHelp(PKG.version).includes('doctor'))
})

test('P0：log-doctor 兼容新版 Cordis service is not injected 报错文案', () => {
  const dir = tmpPluginDir('log-cordis-v2')
  fs.writeFileSync(path.join(dir, 'dsh-startup.log'), 'Error: service "sessions" is not injected\n', 'utf8')
  const res = diagnoseLogs({ logsDir: dir, crashDir: path.join(dir, 'none') })
  assert.ok(res.runs[0]?.signals?.some((s) => s.id === 'undeclared-inject'), '应命中 undeclared-inject 信号')

})

test('P0：env-doctor SERVICE_SIGNATURES 覆盖 0.2.3-alpha.4 sessions 服务静默悬空检测', () => {
  const dir = tmpPluginDir('sessions-sig')
  const fakeHome = tmpPluginDir('fake-dsh-home')
  const prevHome = process.env.HOME
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 't-sessions-plug', version: '1.0.0', main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.3-alpha.4' },
    }))
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const inject = ["sessions"]\nexport function apply(ctx) {}\n')
    const profDir = path.join(fakeHome, '.dsh', 'profiles', 'web')
    fs.mkdirSync(profDir, { recursive: true })
    const patchFile = path.join(profDir, 'cordis.patch.yml')
    fs.writeFileSync(patchFile, 'plugins:\n  - t-sessions-plug\n', 'utf8')
    process.env.HOME = fakeHome
    const res = diagnoseActivation(dir, [{ profile: 'web', patchFile, patchEntries: ['t-sessions-plug'], globalPatchFile: null }])
    assert.ok(res.pendingRisks.some((r) => r.service === 'sessions'), '未提供 dsh-session-store 时应检出 sessions 静默悬空风险')
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('P1：run.mjs 支持多目录批处理模式并输出 batch 汇总 JSON', () => {
  const d1 = tmpPluginDir('batch-a')
  const d2 = tmpPluginDir('batch-b')
  for (const [d, name] of [[d1, 't-batch-a'], [d2, 't-batch-b']]) {
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', dsh: {} }))
    fs.writeFileSync(path.join(d, 'index.js'), 'export function apply() {}\n')
  }
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, 'run.mjs'), d1, d2, '--offline', '--no-typecheck', '--no-log', '--no-smoke', '--compact'], { encoding: 'utf8' })
  assert.strictEqual(r.status, 0, `批处理应通过，实际 stderr=${r.stderr}`)
  const data = JSON.parse(r.stdout)
  assert.strictEqual(data.batch, true)
  assert.strictEqual(data.count, 2)
  assert.strictEqual(data.passed, 2)
  assert.strictEqual(data.failed, 0)
  assert.strictEqual(data.results.length, 2)
  assert.ok(data.results.some((x) => x.plugin === 't-batch-a@1.0.0'))
  assert.ok(data.results.some((x) => x.plugin === 't-batch-b@1.0.0'))
})

test('回归：补丁文本读不到时不再误报「没有提供方」，改披露 unreadableProfiles', () => {
  const dir = tmpPluginDir('act-unreadable')
  const fakeHome = tmpPluginDir('fake-dsh-home-empty')
  const prevHome = process.env.HOME, prevDsh = process.env.DSH_PFA_DSH_HOME
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 't-unreadable', version: '1.0.0', main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.3-alpha.4' },
    }))
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const inject = ["sessions"]\nexport function apply(ctx) {}\n')
    // 假家目录里没有 profiles，补丁文本两条路径都读不到；DSH_PFA_DSH_HOME 一并改掉，避免回落读到真实用户补丁
    process.env.HOME = fakeHome
    process.env.DSH_PFA_DSH_HOME = path.join(fakeHome, '.dsh')
    const res = diagnoseActivation(dir, [{ profile: 'web', patchFile: path.join(fakeHome, 'nope', 'cordis.patch.yml'), patchEntries: ['t-unreadable'], globalPatchFile: null }])
    assert.strictEqual(res.pendingRisks.length, 0, '读不到补丁文本不能断言该 profile 缺提供方')
    assert.deepStrictEqual(res.unreadableProfiles, ['web'], '读不到的 profile 要如实披露')
    assert.strictEqual(res.verdict, 'OK', '读不到不等于缺提供方，verdict 不应被假阳性拉到 WARN')
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevDsh === undefined) delete process.env.DSH_PFA_DSH_HOME
    else process.env.DSH_PFA_DSH_HOME = prevDsh
  }
})
