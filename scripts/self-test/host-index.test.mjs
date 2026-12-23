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
import { buildHostIndex, ensureHostIndex, querySymbol, diffHostIndexes, indexFilePath, listIndexFiles, saveHostIndex, NARROW_MAX, KEEP_FILES } from '../lib/host-index.mjs'
import { SYMBOL_TEXT_PRESENCE, GUIDE_STATE } from '../lib/run-states.mjs'
import { querySeams, resolveGuideRoot } from '../seams.mjs'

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
  const index = buildHostIndex([root], { version: '0.0.0-test' })
  assert.strictEqual(index.fileCount, 350, '350 个文件都要进索引')
  const hit = querySymbol(index, 'defineTool')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
  assert.strictEqual(hit.hitFiles, 1)
  assert.strictEqual(hit.evidence[0].line, 1, '证据要带行号')
  assert.ok(hit.evidence[0].file.endsWith('m349.js'), `证据应指向藏着符号的文件: ${hit.evidence[0].file}`)
})

test('零命中给搜索范围规模，不伪造证据', () => {
  const root = fakeHost('hi-absent', { files: 20 })
  const hit = querySymbol(buildHostIndex([root]), 'neverExistedSymbol')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_ABSENT)
  assert.strictEqual(hit.hitFiles, 0)
  assert.deepStrictEqual(hit.evidence, [])
  assert.strictEqual(hit.filesScanned, 20, '「无」要带上扫了多少文件')
})

test('搜索根里一个文件都扫不到时报 unknown，不报 absent', () => {
  const empty = tmpPluginDir('hi-empty')
  const hit = querySymbol(buildHostIndex([empty]), 'defineTool')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.UNKNOWN, '根坏了和符号不存在是两件事')
  assert.strictEqual(hit.mode, 'empty-scope')
})

test('超 2MB 的文件不进索引，但跳过的数量必须披露', () => {
  const root = fakeHost('hi-large', { files: 3, needle: 'smallSymbol' })
  fs.writeFileSync(path.join(root, 'lib', 'big.js'), `// ${'x'.repeat(2 * 1024 * 1024 + 16)}\nexport function onlyInBigFile() {}\n`)
  const index = buildHostIndex([root])
  assert.strictEqual(index.skipped.length, 1, '超大文件要记进 skipped')
  const hit = querySymbol(index, 'onlyInBigFile')
  assert.strictEqual(hit.skippedFiles, 1, '零命中要披露有多少文件没进索引')
})

test('重叠的搜索根按绝对路径去重，命中数不翻倍', () => {
  const root = fakeHost('hi-dedupe', { files: 5, needle: 'sharedSymbol' })
  const once = buildHostIndex([root])
  const twice = buildHostIndex([root, path.join(root, 'lib')])
  assert.strictEqual(twice.fileCount, once.fileCount, '同一文件不能算两次')
  assert.strictEqual(querySymbol(twice, 'sharedSymbol').hitFiles, 1)
})

test('非标识符查询退回全范围直扫，不给假阴性', () => {
  const root = fakeHost('hi-direct', { files: 12, needle: 'plain', extra: 'const a = ctx.uiSession.sessionStatus.getSnapshot()\n' })
  const hit = querySymbol(buildHostIndex([root]), 'ctx.uiSession.sessionStatus')
  assert.strictEqual(hit.mode, 'direct-scan')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
})

test('差分三桶：新增、消失、命中文件数变化', () => {
  const from = fakeHost('hi-from', { files: 4, needle: 'keptSymbol', extra: 'export const goneSymbol = 1\nexport const scopeSymbol = 1\n' })
  const to = fakeHost('hi-to', { files: 4, needle: 'keptSymbol', extra: 'export const freshSymbol = 1\nexport const scopeSymbol = 1\n' })
  fs.writeFileSync(path.join(to, 'lib', 'm0.js'), 'export const scopeSymbol = 2\n')
  const d = diffHostIndexes(buildHostIndex([from], { version: 'a' }), buildHostIndex([to], { version: 'b' }))
  const added = d.added.sample.map((s) => s.symbol), removed = d.removed.sample.map((s) => s.symbol)
  assert.ok(added.includes('freshSymbol'), `新增桶应含 freshSymbol: ${added}`)
  assert.ok(removed.includes('goneSymbol'), `消失桶应含 goneSymbol: ${removed}`)
  assert.ok(d.scopeChanged.sample.some((s) => s.symbol === 'scopeSymbol' && s.toFiles > s.fromFiles), `命中文件数变化要进第三桶: ${JSON.stringify(d.scopeChanged.sample)}`)
  assert.ok(d.boundary.includes('types-diff'), '边界要写明签名级改动仍归 types-diff')
})

test('显式传入的宿主只在内存里建索引，不往缓存落盘', () => {
  const root = fakeHost('hi-nopersist', { files: 6, needle: 'memSymbol' })
  const cache = tmpPluginDir('hi-cache')
  const r = ensureHostIndex({ roots: [root], version: '9.9.9-test', persist: false, env: { DSH_PFA_CACHE_DIR: cache } })
  assert.strictEqual(r.source, 'memory')
  assert.ok(!fs.existsSync(indexFilePath('9.9.9-test', { DSH_PFA_CACHE_DIR: cache })), 'persist=false 不该写文件')
  const hit = querySymbol(r.index, 'memSymbol')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
})

test('seams 接上索引：宿主证据带命中文件数、行号证据与索引来源', () => {
  const root = fakeHost('hi-seams', { files: 320, needle: 'installBundle' })
  const guideRoot = tmpPluginDir('hi-guide')
  const hostInfo = { version: '0.0.0-test', source: 'test', location: path.join(root, 'lib') }
  const r = querySeams('installBundle', { guideRoot, hostInfo })
  assert.strictEqual(r.hostEvidence.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, '藏在第 320 个文件里的符号必须命中')
  assert.strictEqual(r.hostEvidence.hitFiles, 1)
  assert.ok(r.hostEvidence.evidence[0].line >= 1, '证据要带行号')
  assert.strictEqual(r.hostEvidence.index.source, 'memory', '显式宿主不落盘')
  assert.ok(r.hostEvidence.caveat.includes('弱证据'), '证据强度要如实标注')
})

test('指南侧没读到时不说「指南未提及」：四态各给各的结论，宿主证据照给', () => {
  const root = fakeHost('hi-guide-state', { files: 8, needle: 'guideStateProbe' })
  const hostInfo = { version: '0.0.0-test', source: 'test', location: path.join(root, 'lib') }
  const query = 'guideStateProbe'

  // 1. 根可读但一份指南都没有
  const empty = querySeams(query, { guideRoot: tmpPluginDir('hi-guide-empty'), hostInfo })
  assert.strictEqual(empty.guide.state, GUIDE_STATE.EMPTY)
  assert.strictEqual(empty.hostEvidence.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, '宿主侧证据不能被指南侧拖累')
  assert.strictEqual(empty.conclusion.verdict, 'text-present-guide-unavailable')
  assert.ok(!empty.conclusion.text.includes('指南未提及'), '没读到指南不能说「指南未提及」')
  assert.ok(empty.conclusion.text.includes('这一路没核查'), '要写明这一路没核查')

  // 2. 本机没有指南根
  const noRoot = querySeams(query, { guideRootInfo: { root: null, source: 'none' }, hostInfo })
  assert.strictEqual(noRoot.guide.state, GUIDE_STATE.NO_ROOT)
  assert.strictEqual(noRoot.conclusion.verdict, 'text-present-guide-unavailable')
  assert.ok(!noRoot.conclusion.text.includes('指南未提及'))

  // 3. 指南侧读不到（缓存根不是目录）
  const unreadable = querySeams(query, { guideRootInfo: { root: null, source: 'none', state: GUIDE_STATE.UNREADABLE, reason: 'ENOTDIR' }, hostInfo })
  assert.strictEqual(unreadable.guide.state, GUIDE_STATE.UNREADABLE)
  assert.ok(unreadable.conclusion.text.includes('ENOTDIR'), '读不到的原因要写进结论')

  // 4. 对照：真读到指南但没提这个词，才配说「指南未提及」
  const guideRoot = tmpPluginDir('hi-guide-loaded')
  const guideFile = path.join(guideRoot, 'v0.2.1-alpha.2', 'topic-fixture', 'guide.md')
  fs.mkdirSync(path.dirname(guideFile), { recursive: true })
  fs.writeFileSync(guideFile, '---\nkind: upgrade-guide\ndescription: "fixture"\n---\n# Fixture change\n\n## Change\n\nThe package @deepseek-ai/dsh-settings was removed.\n\n## Migration\n\n1. Replace legacyEntryWay() with modernEntryWay().\n')
  const loaded = querySeams(query, { guideRoot, hostInfo })
  assert.strictEqual(loaded.guide.state, GUIDE_STATE.LOADED, '读到了指南就要如实标 loaded')
  assert.strictEqual(loaded.conclusion.verdict, 'text-present-no-guide-record', '读到了才用原判据')
  assert.ok(loaded.conclusion.text.includes('指南未提及'))
})

test('resolveGuideRoot：缓存根读不到与本机没有缓存要分开报', () => {
  const prev = process.env.DSH_PFA_CACHE_DIR
  try {
    const notADir = path.join(tmpPluginDir('hi-cache-notdir'), 'cache-is-a-file')
    fs.writeFileSync(notADir, 'x')
    process.env.DSH_PFA_CACHE_DIR = notADir
    const broken = resolveGuideRoot({})
    assert.strictEqual(broken.root, null)
    assert.strictEqual(broken.state, GUIDE_STATE.UNREADABLE, '读不到不能报成「本机没有缓存」')
    assert.ok(broken.reason, '要带原因')

    process.env.DSH_PFA_CACHE_DIR = path.join(tmpPluginDir('hi-cache-missing'), 'nope')
    const missing = resolveGuideRoot({})
    assert.strictEqual(missing.root, null)
    assert.notStrictEqual(missing.state, GUIDE_STATE.UNREADABLE, '目录不存在是常态，不是读不到')
  } finally {
    if (prev === undefined) delete process.env.DSH_PFA_CACHE_DIR
    else process.env.DSH_PFA_CACHE_DIR = prev
  }
})

test('索引：子目录读不到时收进 unreadable，零命中如实标注范围不完整（2026-12-18 四态收口残留）', () => {
  // 真子目录撤掉读权限：walk 递归到它时 readdirSync 必抛 EACCES。
  // 旧实现直接 return 跳过、只有部分文件进索引，零命中照样报 text-absent。
  if (process.platform === 'win32') return { skipped: 'Windows 目录 ACL 与 POSIX 权限不同，此构造不适用' }
  if (typeof process.getuid === 'function' && process.getuid() === 0) return { skipped: 'root 忽略目录权限，EACCES 不可达' }
  const root = fakeHost('hi-unreadable-dir', { files: 3, needle: 'visibleSymbol' })
  const blocked = path.join(root, 'lib', 'blocked')
  fs.mkdirSync(blocked)
  fs.writeFileSync(path.join(blocked, 'hidden.js'), 'export function hiddenSymbol() {}\n')
  fs.chmodSync(blocked, 0o000)
  try {
    const listed = listIndexFiles([root])
    assert.ok(listed.unreadable.length >= 1, `读不到的子目录必须登记: ${JSON.stringify(listed.unreadable)}`)
    const index = buildHostIndex([root])
    assert.ok(index.unreadable?.length >= 1, '索引要带 unreadable 清单')
    assert.ok(!index.files.some((f) => f.includes('blocked')), '被挡住目录里的文件不得进索引')
    const hit = querySymbol(index, 'neverExistedSymbol')
    assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_ABSENT, '已扫范围内确实没有')
    assert.strictEqual(hit.unreadableDirs, index.unreadable.length, '零命中必须带不可读子目录数，不能当全量不存在')
    const found = querySymbol(index, 'visibleSymbol')
    assert.strictEqual(found.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
    assert.strictEqual(found.unreadableDirs, index.unreadable.length, '命中时也带上，范围的完整性与命中无关')
  } finally {
    try { fs.chmodSync(blocked, 0o755) } catch {}
  }
})

test('索引：无不可读子目录时输出不带 unreadableDirs（成功路径形状不变）', () => {
  const root = fakeHost('hi-clean-scope', { files: 3, needle: 'cleanSymbol' })
  const index = buildHostIndex([root])
  assert.deepStrictEqual(index.unreadable, [])
  const hit = querySymbol(index, 'neverExistedSymbol')
  assert.ok(!('unreadableDirs' in hit), '干净范围零命中不应多出字段')
})

test('seams：指南部分读不到时结论文案点明覆盖范围，不误称「无指南根」（文本归因四态收口）', () => {
  // 指南根可读、读到一份、另一份读不到：state 仍是 loaded，但「未提及」只覆盖已读部分。
  const guideRoot = tmpPluginDir('hi-guide-partial')
  const badDir = path.join(guideRoot, 'v0.2.1-alpha.2', 'bad-topic')
  fs.mkdirSync(path.join(badDir, 'guide.md'), { recursive: true })
  const goodFile = path.join(guideRoot, 'v0.2.1-alpha.2', 'good-topic', 'guide.md')
  fs.mkdirSync(path.dirname(goodFile), { recursive: true })
  fs.writeFileSync(goodFile, '# Fixture\n\n## Change\n\nThe package @deepseek-ai/dsh-settings was removed.\n\n## Migration\n\n1. Replace x.\n')
  const r = querySeams('nevermentionedSymbol', { guideRoot, hostInfo: null })
  assert.strictEqual(r.guide.state, GUIDE_STATE.LOADED)
  assert.ok(r.guide.unreadable?.length >= 1, '部分指南读不到必须进 guide.unreadable')
  assert.ok(r.conclusion.text.includes('没读到'), '结论文案必须点明指南侧未全核查')
  assert.ok(!r.conclusion.text.includes('无指南根'), '已读到指南就不能说「无指南根」')
})

// ---- 2026-12-19：软链包目录、读不出的文件、证据绝对路径 ----

test('索引走软链：包目录是软链时符号照样命中，旧实现报不存在', () => {
  if (process.platform === 'win32') return { skipped: 'Windows 建软链需要特权' }
  const root = tmpPluginDir('hi-symlink')
  const store = tmpPluginDir('hi-symlink-store')
  const pkg = path.join(store, 'real-pkg', 'lib')
  fs.mkdirSync(pkg, { recursive: true })
  fs.writeFileSync(path.join(pkg, 'index.js'), 'export function linkedOnlySymbol() { return 1 }\n')
  fs.writeFileSync(path.join(root, 'a.js'), 'export function plainSymbol() { return 2 }\n')
  // pnpm 布局：node_modules 下的包目录与包文件都是软链；同一真实目录挂两个名字只算一份
  const scope = path.join(root, 'node_modules')
  fs.mkdirSync(scope, { recursive: true })
  fs.symlinkSync(path.join(store, 'real-pkg'), path.join(scope, 'real-pkg'), 'dir')
  fs.symlinkSync(path.join(store, 'real-pkg'), path.join(scope, 'alias-pkg'), 'dir')
  fs.symlinkSync(path.join(root, 'a.js'), path.join(scope, 'a-link.js'), 'file')
  const index = buildHostIndex([root, scope], { version: '0.0.0-test' })
  assert.strictEqual(index.fileCount, 2, `两个真实文件：${JSON.stringify(index.files)}`)
  assert.deepStrictEqual(index.unreadable, [])
  const linked = querySymbol(index, 'linkedOnlySymbol')
  assert.strictEqual(linked.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, '软链包目录里的符号不能报不存在')
  assert.strictEqual(linked.hitFiles, 1)
  assert.strictEqual(linked.evidence[0].abs, path.join(scope, 'alias-pkg', 'lib', 'index.js'), '证据给磁盘上的绝对路径')
  assert.strictEqual(querySymbol(index, 'plainSymbol').hitFiles, 1, '软链文件与原文件是同一份，不翻倍')
})

test('索引证据带绝对路径；列到却读不出内容的文件如实披露、不计入已扫文件数', () => {
  const root = fakeHost('hi-abs-evidence', { files: 3 })
  const index = buildHostIndex([root], { version: '0.0.0-test' })
  const hit = querySymbol(index, 'defineTool')
  assert.strictEqual(hit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
  // file 是「搜索根序号/相对路径」的内部编码（0/lib/…），读者得自己对 checkedWhere 才知道 0 是哪
  assert.ok(hit.evidence[0].file.startsWith('0/'), hit.evidence[0].file)
  assert.strictEqual(hit.evidence[0].abs, path.join(root, 'lib', 'm2.js'))
  assert.ok(fs.existsSync(hit.evidence[0].abs), 'abs 必须是磁盘上真实存在的路径')
  assert.ok(!('unreadableFiles' in hit), '没有读不出的文件时不带该字段')

  if (process.platform !== 'win32' && !(typeof process.getuid === 'function' && process.getuid() === 0)) {
    fs.chmodSync(path.join(root, 'lib', 'm1.js'), 0o000)
    let partial
    try { partial = buildHostIndex([root], { version: '0.0.0-test' }) }
    finally { fs.chmodSync(path.join(root, 'lib', 'm1.js'), 0o644) }
    assert.strictEqual(partial.fileCount, 2, '读不出的文件不算进已扫文件数')
    assert.deepStrictEqual(partial.unreadableFiles.map((u) => u.file), ['0/lib/m1.js'])
    const zero = querySymbol(partial, 'v0')
    assert.strictEqual(zero.unreadableFiles, 1, '零命中要带读不出的文件数，不能当全量不存在')
  }
})

test('seams：宿主侧证据每条都带可直达的绝对路径', () => {
  const host = fakeHost('hi-seams-abs', { files: 12, needle: 'seamsAbsNeedle' })
  const r = querySeams('seamsAbsNeedle', { guideRoot: tmpPluginDir('hi-seams-abs-guide'), hostInfo: { location: host, version: '0.0.0-test' } })
  assert.strictEqual(r.hostEvidence.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT)
  assert.strictEqual(r.hostEvidence.evidence.length, 1)
  assert.strictEqual(r.hostEvidence.evidence[0].abs, path.join(host, 'lib', 'm11.js'))
})

test('索引 s5：高频词截断保体量仍支持段交集、saveHostIndex 自动回收同版本旧 schema、fastRootStamp 快速命中且 verify 强校', () => {
  const root = fakeHost('hi-s5-cache', { files: 6, needle: 'ctx.uniqueEndpoint' })
  const cache = tmpPluginDir('hi-s5-cache-dir')
  const env = { DSH_PFA_CACHE_DIR: cache }
  const idxDir = path.join(cache, 'host-index')
  fs.mkdirSync(idxDir, { recursive: true })
  // 放入同版本旧 schema 与其它版本索引：保存 s5 时只回收同版本旧 schema，不动其它版本
  const oldSameVer = path.join(idxDir, 'v9.9.8.s4.json.gz')
  const otherVer = path.join(idxDir, 'v9.9.7.s5.json.gz')
  fs.writeFileSync(oldSameVer, 'stale')
  fs.writeFileSync(otherVer, 'keep')

  const first = ensureHostIndex({ roots: [root], version: '9.9.8', persist: true, env })
  assert.strictEqual(first.source, 'built')
  assert.ok(first.index.rootStamp, 's5 索引应落盘 rootStamp')
  assert.ok(!fs.existsSync(oldSameVer), '落盘 s5 后同版本旧 schema 应自动清理')
  assert.ok(fs.existsSync(otherVer), '其它宿主版本的索引必须保留供 --diff 使用')

  // 快速命中走内存缓存（同进程零反序列化），verify 强校绕过内存缓存走磁盘指纹校验返回 cache
  const second = ensureHostIndex({ roots: [root], version: '9.9.8', persist: true, env })
  assert.strictEqual(second.source, 'memory-cache')
  const verified = ensureHostIndex({ roots: [root], version: '9.9.8', persist: true, verify: true, env })
  assert.strictEqual(verified.source, 'cache')

  // 模拟高频段被截断（c: 1）：段交集跳过高频段，仍能靠另一低频段精确命中带点符号，且零命中不误判
  const synthetic = structuredClone(first.index)
  synthetic.symbols.ctx = { n: NARROW_MAX + 50, f: synthetic.symbols.ctx.f.slice(0, KEEP_FILES), c: 1 }
  const dottedHit = querySymbol(synthetic, 'ctx.uniqueEndpoint')
  assert.strictEqual(dottedHit.status, SYMBOL_TEXT_PRESENCE.TEXT_PRESENT, '高频段标 c:1 时仍应靠低频段收窄命中')
  assert.strictEqual(dottedHit.hitFiles, 1)
  const dottedMiss = querySymbol(synthetic, 'ctx.nonExistentMethod')
  assert.strictEqual(dottedMiss.status, SYMBOL_TEXT_PRESENCE.TEXT_ABSENT, '任一段零命中必须立刻判零命中')
})
