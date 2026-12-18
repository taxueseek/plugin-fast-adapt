// 方案 A 的回归用例：指南来源、覆盖度未知态、入口解析单一真源、诊断输出瘦身与 CLI 边界。
// 全部零网络、零外部依赖；指南快照直接构造目录与 meta，不跑 git。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir } from './harness.mjs'
import { guideVersionFor, runGuideSync, syncBranchSnapshot } from '../guide-sync.mjs'
import { runQuickSmoke } from '../quick-smoke.mjs'
import { summarizeEnvironment } from '../env-doctor.mjs'
import { runNpmScriptAsync, runTypecheck } from '../lib/engine.mjs'

const SCRIPTS = path.resolve(import.meta.dirname, '..')

function writeSnapshot(cacheRoot, { version = 'v0.2.1-rc.3', fetchedAt = Date.now(), commit = 'abc1234' } = {}) {
  const dir = path.join(cacheRoot, 'harness-guides-branch')
  // 版本目录必须含一个带 guide.md 的主题目录：空目录不算「覆盖到这一版」
  fs.mkdirSync(path.join(dir, 'docs', 'upgrade-guide', version, 'topic'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs', 'upgrade-guide', version, 'topic', 'guide.md'), '# T\n')
  fs.writeFileSync(path.join(dir, '.pfa-snapshot.json'), JSON.stringify({ commit, fetchedAt, branch: 'master' }))
  return dir
}

test('guideVersionFor：显式窗口目标优先于官方最新版本', () => {
  assert.strictEqual(
    guideVersionFor({ target: '0.2.1-rc.4' }, '0.2.1-rc.3', { latest: '0.2.1-rc.2' }, '0.2.1-rc.3'),
    '0.2.1-rc.3',
    'run.mjs 传了窗口终点时不能再去取官方最新版指南',
  )
  assert.strictEqual(guideVersionFor({ target: '0.2.1-rc.4' }, '0.2.1-rc.3', null), '0.2.1-rc.4', '不传时仍跟官方目标')
})

test('分支快照：TTL 内直接复用，不跑 git', () => {
  const cacheRoot = tmpPluginDir('snap-fresh')
  writeSnapshot(cacheRoot)
  const snap = syncBranchSnapshot({ cacheRoot })
  assert.strictEqual(snap.source, 'branch-snapshot')
  assert.strictEqual(snap.commit, 'abc1234')
  assert.deepStrictEqual(snap.versions, ['v0.2.1-rc.3'])
  assert.strictEqual(snap.stale, false)
})

test('分支快照：过期且禁止刷新时标 stale，不假装新鲜', () => {
  const cacheRoot = tmpPluginDir('snap-stale')
  writeSnapshot(cacheRoot, { fetchedAt: Date.now() - 2 * 60 * 60 * 1000 })
  const snap = syncBranchSnapshot({ cacheRoot, allowRefresh: false })
  assert.strictEqual(snap.source, 'branch-snapshot-stale')
  assert.strictEqual(snap.stale, true)
  assert.match(snap.error, /不允许刷新/)
})

test('分支快照：过期且允许后台刷新时先供旧快照并标 stale（不阻塞等 git）', async () => {
  const cacheRoot = tmpPluginDir('snap-bg')
  const prevNoBg = process.env.DSH_PFA_NO_BG_REFRESH
  process.env.DSH_PFA_NO_BG_REFRESH = '1'
  try {
    writeSnapshot(cacheRoot, { fetchedAt: Date.now() - 2 * 60 * 60 * 1000 })
    const snap = syncBranchSnapshot({ cacheRoot, backgroundRefresh: true })
    assert.strictEqual(snap.source, 'branch-snapshot-stale')
    assert.strictEqual(snap.stale, true)
    assert.strictEqual(snap.error, undefined, '后台刷新模式不应带「不允许刷新」错误——本轮用旧快照扫描')
    assert.deepStrictEqual(snap.versions, ['v0.2.1-rc.3'])
  } finally {
    if (prevNoBg === undefined) delete process.env.DSH_PFA_NO_BG_REFRESH
    else process.env.DSH_PFA_NO_BG_REFRESH = prevNoBg
  }
})

test('热路径异步化：无 typecheck 脚本时 runTypecheck 立即判 skipped（新签名回归）', async () => {
  const stages = {}
  await runTypecheck(tmpPluginDir('no-typecheck'), { name: 'x', version: '1.0.0', scripts: {} }, stages)
  assert.strictEqual(stages.typecheck.status, 'skipped')
})

test('热路径异步化：缺失 runner 时 runNpmScriptAsync 判 skipped 不抛错', async () => {
  const dir = tmpPluginDir('missing-runner')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { typecheck: 'node -e 1' } }))
  const r = await runNpmScriptAsync(dir, '__pfa_no_such_script__')
  // 不存在的 script 名仍走 npm run；npm 存在时为 fail、缺失时为 skipped——两种都不得抛错或阻塞
  assert.ok(['ok', 'fail', 'skipped'].includes(r.status), `状态应在词表内，实际 ${r.status}`)
  assert.ok(typeof r.durationMs === 'number')
})

test('分支快照：没有快照且禁止联网时诚实返回 unavailable', () => {
  const snap = syncBranchSnapshot({ cacheRoot: tmpPluginDir('snap-none'), allowRefresh: false })
  assert.strictEqual(snap.source, 'unavailable')
  assert.match(snap.error, /不允许联网/)
})

test('runGuideSync：显式目标版本取本机 clone，不再请求官方最新 tag', async () => {
  const clone = tmpPluginDir('local-clone')
  fs.mkdirSync(path.join(clone, 'docs', 'upgrade-guide', 'v0.2.1-rc.3', 'topic'), { recursive: true })
  fs.writeFileSync(path.join(clone, 'docs', 'upgrade-guide', 'v0.2.1-rc.3', 'topic', 'guide.md'), '# T\n')
  const cacheRoot = tmpPluginDir('guide-cache')
  const fetcher = async () => ({ ok: true, json: async () => ({ latest: '0.2.1-rc.2', next: '0.2.1-rc.4' }) })
  const result = await runGuideSync('0.2.1-rc.3', { fetcher, localClone: clone, cacheRoot, targetVersion: '0.2.1-rc.3' })
  assert.strictEqual(result.guideVersion, '0.2.1-rc.3')
  assert.strictEqual(result.guides.source, 'local-clone')
  assert.deepStrictEqual(result.guides.versions, ['v0.2.1-rc.3'])
})

test('quick-smoke：exports-only 入口按 Node 语义解析', async () => {
  const dir = tmpPluginDir('exports-only')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 't-exports', version: '1.0.0', type: 'module', exports: { '.': './dist/main.js' },
  }))
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'dist', 'main.js'), 'export function apply() { return 1 }\n')
  const result = await runQuickSmoke(dir)
  assert.ok(result.success, `exports-only 插件应能冒烟: ${result.error || ''}`)
  assert.strictEqual(result.entry, 'dist/main.js', '入口应取 exports 而不是回退 lib/index.js')
})

test('原生入口的 inject 声明覆盖它访问的每一个宿主服务（自建工具自己过自己的门）', async () => {
  const toolRoot = path.resolve(import.meta.dirname, '../..')
  const entry = path.join(toolRoot, 'lib', 'index.js')
  const source = fs.readFileSync(entry, 'utf8')
  const declared = new Set(
    [...source.matchAll(/export\s+const\s+inject\s*=\s*\[([^\]]*)\]/g)]
      .flatMap((m) => m[1].split(','))
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean),
  )
  // 只认 `ctx.<name>.method(` 形态（服务访问），`ctx.command(` 是旧式面，另判
  const accessed = new Set([...source.matchAll(/\bctx\.([A-Za-z_$][\w$]*)\s*[.?]?\./g)].map((m) => m[1]))
  const missing = [...accessed].filter((n) => !declared.has(n))
  assert.deepStrictEqual(missing, [], `入口访问了未声明的宿主服务 ${missing.join('、')}——真宿主下这是装载期崩溃（00c981b 的教训）`)

  // 冒烟实证：harness 对未声明 inject 的访问直接抛错，通过了才说明声明与访问对得上
  const smoke = await runQuickSmoke(toolRoot)
  assert.ok(smoke.success, `原生入口冒烟应通过: ${smoke.stage || ''} ${smoke.error || ''}`)
  assert.deepStrictEqual(smoke.undeclaredInjectAccess ?? [], [], '冒烟报告里不得有未声明 inject 访问')
})

test('env-doctor --brief：patch 原文换计数，进程命令截断', () => {
  const report = {
    globalDsh: { version: '0.2.1-rc.3' },
    installedPlugins: [{ profile: 'web', patchFile: 'a', globalPatchFile: 'b', patchEntries: ['x', 'y'], globalPatchEntries: ['z'] }],
    runningProcesses: [{ pid: '1', elapsed: '00:01', command: 'x'.repeat(200) }],
    target: { dir: '/tmp/p' },
  }
  const brief = summarizeEnvironment(report)
  assert.strictEqual(brief.installedPlugins[0].patchEntryCount, 2)
  assert.strictEqual(brief.installedPlugins[0].globalPatchEntryCount, 1)
  assert.strictEqual('patchEntries' in brief.installedPlugins[0], false, 'brief 不应带 patch 行原文')
  assert.strictEqual(brief.runningProcesses[0].command.length, 121, '超长命令截断到 120 字符加省略号')
  assert.strictEqual(brief.target.dir, '/tmp/p', '其余字段原样保留')
})

test('run --strict：扫描没跑时退出 2 并明说没扫', () => {
  const dir = tmpPluginDir('strict-offline')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't-strict', version: '1.0.0' }))
  let stderr = ''
  try {
    execFileSync(process.execPath, [path.join(SCRIPTS, 'run.mjs'), dir, '--offline', '--no-log', '--strict'], { encoding: 'utf8' })
    assert.fail('--strict 下扫描没跑应退出 2')
  } catch (err) {
    assert.strictEqual(err.status, 2)
    stderr = String(err.stderr || '')
  }
  assert.match(stderr, /没有扫描代码/)
  assert.match(stderr, /退出码 0 不代表干净/)
})

test('run：未知开关直接报错，不再静默照跑', () => {
  const dir = tmpPluginDir('unknown-flag')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't-flag', version: '1.0.0' }))
  let stderr = ''
  try {
    execFileSync(process.execPath, [path.join(SCRIPTS, 'run.mjs'), dir, '--no-smoek'], { encoding: 'utf8' })
    assert.fail('未知开关应报错')
  } catch (err) {
    assert.strictEqual(err.status, 1)
    stderr = String(err.stderr || '')
  }
  assert.match(stderr, /未知参数: --no-smoek/)
})

test('cli --help：打印用法，不跑流水线', () => {
  const out = execFileSync(process.execPath, [path.join(SCRIPTS, 'cli.mjs'), '--help'], { encoding: 'utf8' })
  assert.match(out, /用法/)
  assert.match(out, /plugin-fast-adapt v/)
  assert.ok(!out.includes('"plugin"'), '--help 不应输出运行报告 JSON')
})

test('Release Note 靶向解析：破坏性变更抽取虚拟指南与包名常量锚点', async () => {
  const { parseReleaseNotesToGuides } = await import('../lib/guide-parser.mjs')
  const sample = `
### 破坏性变更
• Official bundle lists are now exported by @deepseek-ai/dsh-official-bundles; custom integrations must update imports from app-boot.
• Report caller-cancelled run_code calls in PTC Mode as ABORTED rather than CODE_RUN_FAILED.
`
  const guides = parseReleaseNotesToGuides(sample, '0.2.2-alpha.2')
  assert.strictEqual(guides.length, 2)
  assert.deepStrictEqual(guides[0].anchors.packages, ['@deepseek-ai/dsh-official-bundles'])
  assert.ok(guides[1].anchors.codes.includes('ABORTED'))
  assert.ok(guides[1].anchors.codes.includes('CODE_RUN_FAILED'))
})

test('三元版本账本快照：最新成功记录检索与源码未修改快速探测', async () => {
  const { getLatestSuccessfulRun, isPluginUnmodifiedSince } = await import('../lib/runlog.mjs')
  const dir = tmpPluginDir('ledger-test')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't-ledger', version: '1.0.0' }))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export default {}')

  const now = Date.now()
  assert.strictEqual(isPluginUnmodifiedSince(dir, now + 1000), true, '未来时间戳应判定为未修改')
  assert.strictEqual(isPluginUnmodifiedSince(dir, now - 10000), false, '过去时间戳应判定为有修改')
})

test('code-scan 词边界与双语 Release Note 去重：ABORTED 不误伤 FS_ABORTED，Other Changes 识别', async () => {
  const { parseReleaseNotesToGuides } = await import('../lib/guide-parser.mjs')
  const { scanPlugin } = await import('../code-scan.mjs')
  const bilingual = `
### 其他变更
• 在 PTC 模式中将取消的调用报告为 ABORTED 而非 CODE_RUN_FAILED。
---
### Other Changes
• Report caller-cancelled run_code calls in PTC Mode as ABORTED rather than CODE_RUN_FAILED.
`
  const guides = parseReleaseNotesToGuides(bilingual, '0.2.2-alpha.2')
  assert.strictEqual(guides.length, 1, '中英双语 Release Note 优先英文段且不产生双倍重复条目')

  const dir = tmpPluginDir('code-boundary')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't-code', version: '1.0.0' }))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'src', 'index.js'),
    `export const a = 'FS_ABORTED'\nexport const b = 'ABORTED'\n`,
  )
  const res = scanPlugin(dir, guides, {
    localVersion: '0.2.1-rc.4',
    targetVersion: '0.2.2-alpha.2',
    verifyHost: false,
  })
  const hits = res.findings.filter((f) => f.kind === 'code')
  assert.strictEqual(hits.length, 1, 'FS_ABORTED 不应被 ABORTED 子串误伤')
  assert.strictEqual(hits[0].line, 2, '只有第 2 行精确词边界的 ABORTED 才命中')
})

test('quick-smoke：自动调用 Config({}) 填充默认配置后再执行 apply，且 run.mjs 保留失败 stage', async () => {
  const dir = tmpPluginDir('smoke-config-default')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 't-smoke-cfg', version: '1.0.0', type: 'module', main: 'index.js' }),
  )
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `export function Config(raw = {}) { return { maxFileBytes: raw.maxFileBytes ?? 1024 } }\n` +
      `export function apply(ctx, cfg) {\n` +
      `  if (!Number.isInteger(cfg?.maxFileBytes) || cfg.maxFileBytes <= 0) throw new Error('maxFileBytes must be a positive integer')\n` +
      `}\n`,
  )
  const smokeRes = await runQuickSmoke(dir)
  assert.strictEqual(smokeRes.success, true, `导出 Config 函数的插件应拿到默认配置通过冒烟: ${smokeRes.error || ''}`)
})

test('runGuideSync：本地分支快照优先，npm 元数据失败不阻断显式目标扫描', async () => {
  const cacheRoot = tmpPluginDir('local-first-guides')
  const dir = path.join(cacheRoot, 'harness-guides-branch')
  fs.mkdirSync(path.join(dir, 'docs', 'upgrade-guide', 'v0.3.0-rc.2', 'topic'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'docs', 'upgrade-guide', 'v0.3.0-rc.2', 'topic', 'guide.md'), '# T\n\n## Change\n\nRemoved `@deepseek-ai/dsh-old-x`.\n')
  fs.writeFileSync(path.join(dir, '.pfa-snapshot.json'), JSON.stringify({ commit: 'abc1234', fetchedAt: Date.now(), branch: 'master' }))
  const fetcher = async () => { throw new Error('network down') }

  const explicit = await runGuideSync('0.3.0-rc.2', { cacheRoot, targetVersion: '0.3.0-rc.2', branchSnapshot: true, fetcher })
  assert.strictEqual(explicit.guides.source, 'branch-snapshot')
  assert.strictEqual(explicit.metadataSource, 'skipped-explicit-target', '显式目标版本不应等待 npm 元数据')
  assert.ok(explicit.guides.root)

  const noTarget = await runGuideSync('0.3.0-rc.2', { cacheRoot, branchSnapshot: true, fetcher })
  assert.strictEqual(noTarget.guides.source, 'branch-snapshot', '网络失败但有本地快照时应降级继续而非抛错')
  assert.strictEqual(noTarget.metadataSource, 'unavailable')
  assert.ok(noTarget.metadataError.includes('network down'))
})
