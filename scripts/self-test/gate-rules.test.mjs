// gate-rules.test.mjs —— 出生证三条确定式硬门禁（清单 / 命名投影 / 明文密钥）。
//
// 借鉴面来自官方 plugin-dev validator 的清单结构检查，但每条必须是可执行判定，
// 且有两侧夹具：坏样本必红、干净样本必绿。只测「门判得对」，不测引擎编排。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from './harness.mjs'
import { scaffoldPlugin } from '../scaffold.mjs'
import { runWriteGate } from '../write-gate.mjs'
import { probeEnvironment } from '../env-doctor.mjs'
import { checkPluginManifest, checkNamingProjection, scanHardcodedSecrets } from '../lib/gate-rules.mjs'
import { readPackageJson } from '../lib/package-json.mjs'
import { tmpPluginDir } from './harness.mjs'

const gateEnvWithoutDsh = (dir) => ({ ...probeEnvironment(dir), globalDsh: null })

async function scaffoldTo(name, options) {
  const dir = tmpPluginDir(`gate-${name}`)
  return scaffoldPlugin({ outDir: dir, harnessVersion: '0.2.1-rc.3', ...options })
}

function gateOf(gate, name) {
  const hit = gate.hardGates.find((g) => g.gate === name)
  assert.ok(hit, `出生证应含 ${name} 门，实得 ${gate.hardGates.map((g) => g.gate).join('、')}`)
  return hit
}

test('清单门：无 plugin.json 时诚实跳过（DSH 原生插件不带此清单）', async () => {
  const result = await scaffoldTo('manifest-absent', { coordinate: 'taxueseek/gate-manifest-absent', form: 'tool' })
  const check = checkPluginManifest(result.outDir)
  assert.strictEqual(check.pass, true)
  assert.strictEqual(check.skipped, true)
})

test('清单门：合法清单通过，坏 name 与缺 version 各判红并点名', async () => {
  const dir = tmpPluginDir('manifest-bad')
  fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'Bad Name With Spaces',
    description: 'x',
    author: { name: 42 },
  }, null, 2))
  const bad = checkPluginManifest(dir)
  assert.strictEqual(bad.pass, false)
  assert.match(bad.detail, /kebab/)
  assert.match(bad.detail, /version/)

  fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'good-plugin', version: '0.1.0', description: 'demo', author: { name: 't' },
  }, null, 2))
  const good = checkPluginManifest(dir)
  assert.strictEqual(good.pass, true, good.detail)
})

test('命名门：干净骨架五形态全绿（登记面与实现面设计上同源）', async () => {
  for (const form of ['tool', 'hook', 'service', 'config', 'llm-adapter']) {
    const result = await scaffoldTo(`naming-clean-${form}`, { coordinate: `taxueseek/gate-naming-${form}`, form })
    const pkg = readPackageJson(result.outDir)
    const check = checkNamingProjection(result.outDir, pkg)
    assert.strictEqual(check.pass, true, `${form} 干净骨架应过命名门：${check.detail}`)
  }
})

test('命名门：登记工具与入口注册不一致判红（投影漂移）', async () => {
  const result = await scaffoldTo('naming-drift', { coordinate: 'taxueseek/gate-naming-drift', form: 'tool' })
  const manifestPath = path.join(result.outDir, 'dsh-plugin.naming.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.names.tools = ['totally_different_tool']
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const check = checkNamingProjection(result.outDir, readPackageJson(result.outDir))
  assert.strictEqual(check.pass, false)
  assert.match(check.detail, /totally_different_tool/)
})

test('命名门：混合形态入口（默认导出加具名 apply）判红', async () => {
  const result = await scaffoldTo('naming-mixed', { coordinate: 'taxueseek/gate-naming-mixed', form: 'tool' })
  const entry = path.join(result.outDir, 'lib', 'index.js')
  fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8') + '\nexport default class Mixed {}\n')
  const check = checkNamingProjection(result.outDir, readPackageJson(result.outDir))
  assert.strictEqual(check.pass, false, check.detail)
  assert.match(check.detail, /混用/)
})

test('密钥门：字面 sk- 密钥判红且不回显原文；拼接形态诚实放行（静态边界）', async () => {
  const result = await scaffoldTo('secret-lit', { coordinate: 'taxueseek/gate-secret-lit', form: 'tool' })
  const lit = 'sk-' + 'Ab3'.repeat(14)
  const entry = path.join(result.outDir, 'lib', 'index.js')
  fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8') + `\nconst API_KEY = '${lit}'\n`)
  const scan = scanHardcodedSecrets(result.outDir)
  assert.ok(scan.hits.length >= 1, '字面密钥应命中')
  assert.strictEqual(scan.hits[0].file, 'lib/index.js')
  assert.ok(!scan.hits[0].note.includes(lit), '命中信息不许回显密钥原文')
  assert.ok(!JSON.stringify(scan.hits).includes('Ab3Ab3'), 'hits 里不许出现密钥片段')

  // 拼接形态：运行时值相同，静态面没有字面前缀——明确记录为静态边界，不假装能抓。
  const dir2 = tmpPluginDir('secret-concat')
  fs.mkdirSync(path.join(dir2, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir2, 'lib', 'index.js'), `const k = 'sk-' + 'a'.repeat(40)\nexport const name = 'x'\n`)
  const scan2 = scanHardcodedSecrets(dir2)
  assert.strictEqual(scan2.hits.filter((h) => h.pattern === 'sk-prefix').length, 0, '拼接形态静态扫不到前缀，此断言钉住边界而非假装覆盖')
})

test('密钥门：环境变量引用与占位符不误报', async () => {
  const dir = tmpPluginDir('secret-env')
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'lib', 'index.js'), [
    `const key = process.env.MY_API_KEY`,
    `const cfg = { apiKey: process.env.API_KEY }`,
    `export const name = 'x'`,
    '',
  ].join('\n'))
  const scan = scanHardcodedSecrets(dir)
  assert.deepStrictEqual(scan.hits, [], `环境变量引用不应命中：${JSON.stringify(scan.hits)}`)
})

test('出生证集成：三条坏样本各退一门判红，干净骨架六门全绿', async () => {
  const clean = await scaffoldTo('int-clean', { coordinate: 'taxueseek/gate-int-clean', form: 'tool' })
  const cleanGate = await runWriteGate(clean.outDir, { detectEnv: gateEnvWithoutDsh })
  assert.strictEqual(cleanGate.verdict, 'pass', JSON.stringify(cleanGate.hardGates))
  for (const name of ['manifest', 'naming', 'secrets']) assert.strictEqual(gateOf(cleanGate, name).pass, true, `${name} 干净骨架应绿`)

  const badManifest = await scaffoldTo('int-manifest', { coordinate: 'taxueseek/gate-int-manifest', form: 'tool' })
  fs.mkdirSync(path.join(badManifest.outDir, '.claude-plugin'), { recursive: true })
  fs.writeFileSync(path.join(badManifest.outDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'Bad Name', author: { name: 42 } }, null, 2))
  const g1 = await runWriteGate(badManifest.outDir, { detectEnv: gateEnvWithoutDsh })
  assert.strictEqual(g1.verdict, 'fail')
  assert.strictEqual(gateOf(g1, 'manifest').pass, false)

  const badNaming = await scaffoldTo('int-naming', { coordinate: 'taxueseek/gate-int-naming', form: 'tool' })
  const manifestPath = path.join(badNaming.outDir, 'dsh-plugin.naming.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  manifest.names.tools = ['drifted_tool']
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  const g2 = await runWriteGate(badNaming.outDir, { detectEnv: gateEnvWithoutDsh })
  assert.strictEqual(g2.verdict, 'fail')
  assert.strictEqual(gateOf(g2, 'naming').pass, false)

  const badSecret = await scaffoldTo('int-secret', { coordinate: 'taxueseek/gate-int-secret', form: 'tool' })
  const entry = path.join(badSecret.outDir, 'lib', 'index.js')
  fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8') + `\nconst API_KEY = '${'sk-' + 'Ab3'.repeat(14)}'\n`)
  const g3 = await runWriteGate(badSecret.outDir, { detectEnv: gateEnvWithoutDsh })
  assert.strictEqual(g3.verdict, 'fail')
  assert.strictEqual(gateOf(g3, 'secrets').pass, false)
})
