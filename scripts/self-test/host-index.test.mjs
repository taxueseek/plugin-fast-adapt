// host-index.test.mjs —— 宿主符号索引的判据门禁（2026-12-18 假阴性根修）。
//
// 背景：seams 的宿主符号查询扫到 300 个文件就收工，把「没扫到」报成「不存在」。
// 实测 defineTool 在宿主命中上百个文件却报 text-absent，适配会话因此手工 grep 91 次。
// 这里钉住三件事：符号藏在第 350 个文件里也要命中；扫不到文件时报 unknown 不报 absent；
// 差分三桶（新增、消失、命中文件数变化）算得对。全部零网络、零外部依赖、不写真实缓存。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { buildHostIndex, ensureHostIndex, querySymbol, diffHostIndexes, indexFilePath } from '../lib/host-index.mjs'
import { SYMBOL_TEXT_PRESENCE } from '../lib/run-states.mjs'
import { querySeams } from '../seams.mjs'

/** 假宿主树：files 个普通文件，needle 放在第 files 个（超出旧 300 文件截断）。 */
function fakeHost(name, { files = 350, needle = 'defineTool', extra = null } = {}) {
  const root = tmpPluginDir(name)
  const lib = path.join(root, 'lib')
  fs.mkdirSync(lib, { recursive: true })
  for (let i = 0; i < files; i++) {
    fs.writeFileSync(path.join(lib, `m${i}.js`), i === files - 1 ? `export function ${needle}() {}\n` : `export const v${i} = ${i}\n`)
  }
  if (extra) fs.writeFileSync(path.join(lib, 'extra.js'), extra)
  return root
}

test('索引不漏：符号在第 350 个文件里也必须命中（旧实现扫到 300 就报 text-absent）', () => {
  const root = fakeHost('hi-needle')
  try {
    const index = buildHostIndex([root], { version: '0.0.0-test' })
    assert.strictEqual(index.fileCount, 350, '350 个文件都要进索引')
    const hit = querySymbol(index, 'defineTool')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
    assert.strictEqual(hit.hitFiles, 1)
    assert.strictEqual(hit.evidence[0].line, 1, '证据要带行号')
    assert.ok(hit.evidence[0].file.endsWith('m349.js'), `证据应指向藏着符号的文件: ${hit.evidence[0].file}`)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('零命中给搜索范围规模，不伪造证据', () => {
  const root = fakeHost('hi-absent', { files: 20 })
  try {
    const hit = querySymbol(buildHostIndex([root]), 'neverExistedSymbol')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_ABSENT)
    assert.strictEqual(hit.hitFiles, 0)
    assert.deepStrictEqual(hit.evidence, [])
    assert.strictEqual(hit.filesScanned, 20, '「无」要带上扫了多少文件')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('搜索根里一个文件都扫不到时报 unknown，不报 absent', () => {
  const empty = tmpPluginDir('hi-empty')
  try {
    const hit = querySymbol(buildHostIndex([empty]), 'defineTool')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.UNKNOWN, '根坏了和符号不存在是两件事')
    assert.strictEqual(hit.mode, 'empty-scope')
  } finally { fs.rmSync(empty, { recursive: true, force: true }) }
})

test('超 2MB 的文件不进索引，但跳过的数量必须披露', () => {
  const root = fakeHost('hi-large', { files: 3, needle: 'smallSymbol' })
  try {
    fs.writeFileSync(path.join(root, 'lib', 'big.js'), `// ${'x'.repeat(2 * 1024 * 1024 + 16)}\nexport function onlyInBigFile() {}\n`)
    const index = buildHostIndex([root])
    assert.strictEqual(index.skipped.length, 1, '超大文件要记进 skipped')
    const hit = querySymbol(index, 'onlyInBigFile')
    assert.strictEqual(hit.skippedFiles, 1, '零命中要披露有多少文件没进索引')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('重叠的搜索根按绝对路径去重，命中数不翻倍', () => {
  const root = fakeHost('hi-dedupe', { files: 5, needle: 'sharedSymbol' })
  try {
    const once = buildHostIndex([root])
    const twice = buildHostIndex([root, path.join(root, 'lib')])
    assert.strictEqual(twice.fileCount, once.fileCount, '同一文件不能算两次')
    assert.strictEqual(querySymbol(twice, 'sharedSymbol').hitFiles, 1)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('非标识符查询退回全范围直扫，不给假阴性', () => {
  const root = fakeHost('hi-direct', { files: 12, needle: 'plain', extra: 'const a = ctx.uiSession.sessionStatus.getSnapshot()\n' })
  try {
    const hit = querySymbol(buildHostIndex([root]), 'ctx.uiSession.sessionStatus')
    assert.strictEqual(hit.mode, 'direct-scan')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('差分三桶：新增、消失、命中文件数变化', () => {
  const from = fakeHost('hi-from', { files: 4, needle: 'keptSymbol', extra: 'export const goneSymbol = 1\nexport const scopeSymbol = 1\n' })
  const to = fakeHost('hi-to', { files: 4, needle: 'keptSymbol', extra: 'export const freshSymbol = 1\nexport const scopeSymbol = 1\n' })
  try {
    fs.writeFileSync(path.join(to, 'lib', 'm0.js'), 'export const scopeSymbol = 2\n')
    const d = diffHostIndexes(buildHostIndex([from], { version: 'a' }), buildHostIndex([to], { version: 'b' }))
    const added = d.added.sample.map((s) => s.symbol), removed = d.removed.sample.map((s) => s.symbol)
    assert.ok(added.includes('freshSymbol'), `新增桶应含 freshSymbol: ${added}`)
    assert.ok(removed.includes('goneSymbol'), `消失桶应含 goneSymbol: ${removed}`)
    assert.ok(d.scopeChanged.sample.some((s) => s.symbol === 'scopeSymbol' && s.toFiles > s.fromFiles), `命中文件数变化要进第三桶: ${JSON.stringify(d.scopeChanged.sample)}`)
    assert.ok(d.boundary.includes('types-diff'), '边界要写明签名级改动仍归 types-diff')
  } finally {
    fs.rmSync(from, { recursive: true, force: true })
    fs.rmSync(to, { recursive: true, force: true })
  }
})

test('显式传入的宿主只在内存里建索引，不往缓存落盘', () => {
  const root = fakeHost('hi-nopersist', { files: 6, needle: 'memSymbol' })
  const cache = tmpPluginDir('hi-cache')
  try {
    const r = ensureHostIndex({ roots: [root], version: '9.9.9-test', persist: false, env: { DSH_PFA_CACHE_DIR: cache } })
    assert.strictEqual(r.source, 'memory')
    assert.ok(!fs.existsSync(indexFilePath('9.9.9-test', { DSH_PFA_CACHE_DIR: cache })), 'persist=false 不该写文件')
    const hit = querySymbol(r.index, 'memSymbol')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(cache, { recursive: true, force: true })
  }
})

test('seams 接上索引：宿主证据带命中文件数、行号证据与索引来源', () => {
  const root = fakeHost('hi-seams', { files: 320, needle: 'installBundle' })
  const guideRoot = tmpPluginDir('hi-guide')
  try {
    const hostInfo = { version: '0.0.0-test', source: 'test', location: path.join(root, 'lib') }
    const r = querySeams('installBundle', { guideRoot, hostInfo })
    assert.strictEqual(r.hostEvidence.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, '藏在第 320 个文件里的符号必须命中')
    assert.strictEqual(r.hostEvidence.hitFiles, 1)
    assert.ok(r.hostEvidence.evidence[0].line >= 1, '证据要带行号')
    assert.strictEqual(r.hostEvidence.index.source, 'memory', '显式宿主不落盘')
    assert.ok(r.hostEvidence.caveat.includes('弱证据'), '证据强度要如实标注')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(guideRoot, { recursive: true, force: true })
  }
})
