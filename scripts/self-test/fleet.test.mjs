// 集群治理（fleet-sweep）与上游吸纳项（退出码 143、Bundle Resolution Shadow）自检用例。
// 全部零网络、零外部依赖。

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test, tmpPluginDir, tmpDir } from './harness.mjs'
import { auditPlugin } from '../plugin-audit.mjs'
import { dirFingerprint } from '../lib/fingerprint.mjs'
import { discoverPlugins, inspectPlugin, inspectPluginItem, auditToolFailure, samePackageContent, checkBuild, resolveInstalledPluginDir, discoverHostLogOnlyPlugins, dropStaleLogRuns, bootLabel, countHealth, boardIssueText, summarizeIssues, prefetchFleetAudits } from '../fleet-sweep.mjs'
import { LIFECYCLE_STATE, BUILD_STATUS, HEALTH_STATUS } from '../lib/run-states.mjs'
import { parseStartupLog } from '../log-doctor.mjs'

const SCRIPTS = path.resolve(import.meta.dirname, '..')

test('上游吸纳：Bundle Resolution Shadow 遮蔽风险检测', () => {
  const dir = tmpPluginDir('shadow-plugin')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-headless', version: '1.0.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export default {}')

  // 构造模拟宿主环境：官方根目录中包含同名包 @deepseek-ai/dsh-headless
  const mockHostRoot = tmpPluginDir('mock-host-shadow')
  const hostLocation = path.join(mockHostRoot, 'node_modules', '@deepseek-ai', 'dsh')
  const officialHeadless = path.join(mockHostRoot, 'node_modules', '@deepseek-ai', 'dsh-headless')
  fs.mkdirSync(officialHeadless, { recursive: true })
  fs.writeFileSync(path.join(officialHeadless, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-headless', version: '0.2.1' }))
  fs.mkdirSync(hostLocation, { recursive: true })
  fs.writeFileSync(path.join(hostLocation, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.1' }))

  const report = auditPlugin(dir, {
    hostInfo: { location: hostLocation, version: '0.2.1' },
  })

  const shadowFinding = report.findings.find((f) => f.title.includes('Bundle Resolution Shadow'))
  assert.ok(shadowFinding, '应命中宿主安装位同名 Bundle 遮蔽警告')
  assert.strictEqual(shadowFinding.severity, 'HIGH')
  assert.strictEqual(shadowFinding.dimension, 'resilience')
})

test('集群治理：discoverPlugins 正确发现多插件工作区与子目录', () => {
  const workspace = tmpPluginDir('fleet-workspace')
  const p1 = path.join(workspace, 'packages', 'plugin-a')
  const p2 = path.join(workspace, 'packages', 'plugin-b')
  fs.mkdirSync(p1, { recursive: true })
  fs.mkdirSync(p2, { recursive: true })
  fs.writeFileSync(path.join(p1, 'package.json'), JSON.stringify({ name: 'plugin-a', version: '1.0.0' }))
  fs.writeFileSync(path.join(p2, 'package.json'), JSON.stringify({ name: 'plugin-b', version: '2.0.0' }))

  const found = discoverPlugins([workspace])
  assert.strictEqual(found.length, 2)
  assert.ok(found.includes(p1))
  assert.ok(found.includes(p2))
})

test('集群治理：inspectPlugin 识别未构建与健康状态', () => {
  const dirHealthy = tmpPluginDir('fleet-healthy')
  fs.writeFileSync(path.join(dirHealthy, 'package.json'), JSON.stringify({ name: 'p-healthy', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dirHealthy, 'index.js'), 'export default {}')

  const resHealthy = inspectPlugin(dirHealthy, { targetVersion: '0.2.2-alpha.2' })
  assert.strictEqual(resHealthy.status, 'healthy')
  assert.strictEqual(resHealthy.buildStatus, 'OK')

  const dirUnbuilt = tmpPluginDir('fleet-unbuilt')
  fs.writeFileSync(
    path.join(dirUnbuilt, 'package.json'),
    JSON.stringify({ name: 'p-unbuilt', version: '1.0.0', main: 'lib/index.js' }),
  )
  fs.writeFileSync(path.join(dirUnbuilt, 'tsconfig.json'), '{}')
  fs.mkdirSync(path.join(dirUnbuilt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(dirUnbuilt, 'src', 'index.ts'), 'export default {}')

  const resUnbuilt = inspectPlugin(dirUnbuilt, { targetVersion: '0.2.2-alpha.2' })
  assert.strictEqual(resUnbuilt.status, 'broken')
  assert.strictEqual(resUnbuilt.buildStatus, 'UNBUILT')
  assert.ok(resUnbuilt.issues.some((i) => i.includes('产物缺失')))
})

test('集群治理：APP 插件按桌面宿主版本审计，显式 target 不覆盖平台版本', () => {
  const dir = tmpPluginDir('fleet-app-target')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-app-target-demo',
    version: '1.0.0',
    main: 'index.js',
    dsh: { client: { platform: 'web' } },
    peerDependencies: { react: '^18.2.0' },
  }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const inspected = inspectPlugin(
    { name: 'dsh-app-target-demo', dir, profile: 'desktop', platform: 'app', state: 'ENABLED', installed: true },
    {
      hostInfo: { version: '0.2.3-alpha.3', location: tmpPluginDir('fleet-app-target-host') },
      targetVersion: '0.2.3-alpha.3',
      envData: { desktopApp: { hostVersion: '0.2.2-rc.5' } },
    },
  )

  assert.strictEqual(inspected.targetVersion, '0.2.2-rc.5', 'APP 条目应记录实际使用的桌面宿主版本')
  assert.ok(
    !inspected.issues.some((issue) => issue.includes('React 19')),
    `APP 0.2.2-rc.5 不应按 npm 0.2.3-alpha.3 的 React 19 要求误报：${JSON.stringify(inspected.issues)}`,
  )
})

test('集群治理：安装插件只关联同 profile 的宿主日志', () => {
  const dir = tmpPluginDir('fleet-profile-log')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-profile-log-demo', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const base = {
    hostInfo: { version: '0.2.2-rc.5', location: tmpPluginDir('fleet-profile-log-host') },
    targetVersion: '0.2.2-rc.5',
    logFailures: new Map([['dsh-profile-log-demo', 'web profile failure']]),
    logFailuresByProfile: new Map([
      ['web', new Map([['dsh-profile-log-demo', 'web profile failure']])],
      ['desktop', new Map()],
    ]),
  }
  const item = { name: 'dsh-profile-log-demo', dir, profile: 'desktop', platform: 'app', state: 'ENABLED', installed: true }

  const clean = inspectPlugin(item, base)
  assert.ok(!clean.issues.some((issue) => issue.includes('宿主日志异常')), 'web 日志不得污染 desktop 条目')

  const hit = inspectPlugin(item, {
    ...base,
    logFailuresByProfile: new Map([
      ['web', new Map([['dsh-profile-log-demo', 'web profile failure']])],
      ['desktop', new Map([['dsh-profile-log-demo', 'desktop profile failure']])],
    ]),
  })
  assert.ok(hit.issues.some((issue) => issue.includes('desktop profile failure')), '同 profile 日志仍应正常关联')
})

test('集群治理：fleet-sweep CLI --json 结构化输出与退出码', () => {
  const workspace = tmpPluginDir('fleet-cli-test')
  const p1 = path.join(workspace, 'dsh-plugin-good')
  fs.mkdirSync(p1, { recursive: true })
  fs.writeFileSync(
    path.join(p1, 'package.json'),
    JSON.stringify({ name: 'dsh-plugin-good', version: '1.0.0', main: 'index.js', dsh: {} }),
  )
  fs.writeFileSync(path.join(p1, 'index.js'), 'export default {}')

  const out = execFileSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), workspace, '--json'], { encoding: 'utf8' })
  const report = JSON.parse(out)
  assert.strictEqual(report.total, 1)
  assert.strictEqual(report.healthy, 1)
  assert.strictEqual(report.broken, 0)
})

test('集群治理：discoverAllPlugins 多维梳理 Web、APP 与运行中/已禁用生命周期', async () => {
  const { discoverAllPlugins } = await import('../fleet-sweep.mjs')
  const mockEnv = {
    runningProcesses: [{ command: 'node /bin/dsh web' }],
    installedPlugins: [
      {
        profile: 'web',
        patchEntries: ['- plugin-web-live', '- plugin-web-off'],
        globalPatchEntries: ['- plugin-web-off disabled: true'],
      },
      {
        profile: 'desktop',
        patchEntries: ['- plugin-desktop-idle'],
        globalPatchEntries: [],
      },
    ],
  }

  const items = discoverAllPlugins([], { scanInstalled: true, scanWorkspace: false, envData: mockEnv })
  const runningItem = items.find((x) => x.name === 'plugin-web-live')
  const disabledItem = items.find((x) => x.name === 'plugin-web-off')
  const desktopItem = items.find((x) => x.name === 'plugin-desktop-idle')

  assert.ok(runningItem, '应发现运行中的 Web 插件')
  assert.strictEqual(runningItem.platform, 'web')
  assert.strictEqual(runningItem.state, 'RUNNING')

  assert.ok(disabledItem, '应发现禁用的 Web 插件')
  assert.strictEqual(disabledItem.state, 'DISABLED')

  assert.ok(desktopItem, '应发现桌面端 (APP) 插件')
  assert.strictEqual(desktopItem.platform, 'app')
  assert.strictEqual(desktopItem.state, 'ENABLED')
})

test('方案 3 集群自动化适配：resolveInstalledPluginDir 解析真实路径与 applyCompatAndPeerPatch 批量写入账本', async () => {
  const { resolveInstalledPluginDir, applyCompatAndPeerPatch, inspectPlugin } = await import('../fleet-sweep.mjs')
  const fakeDsh = tmpPluginDir('fleet-dsh-home')
  const realPluginDir = tmpPluginDir('fleet-real-plugin')
  fs.writeFileSync(
    path.join(realPluginDir, 'package.json'),
    JSON.stringify({
      name: 'dsh-demo-adapt',
      version: '1.0.0',
      main: 'index.js',
      peerDependencies: { '@deepseek-ai/dsh': '^0.2.1-rc.1' },
      dsh: {
        compatibility: {
          dsh: '^0.2.1-rc.1',
          dshReleases: { '0.2.1-rc.4': 'compatible' },
        },
      },
    }),
  )
  fs.writeFileSync(path.join(realPluginDir, 'index.js'), 'export default {}\n')

  const profileNm = path.join(fakeDsh, 'profiles', 'web', 'node_modules')
  fs.mkdirSync(profileNm, { recursive: true })
  fs.symlinkSync(
    realPluginDir,
    path.join(profileNm, 'dsh-demo-adapt'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )

  const resolved = resolveInstalledPluginDir('dsh-demo-adapt', 'web', fakeDsh)
  assert.strictEqual(resolved, fs.realpathSync(realPluginDir), '应透过 profile 软链解析到插件真实源码目录')

  // 执行批量兼容账本与 Peer 自动修补
  const inspected = inspectPlugin(realPluginDir, { targetVersion: '0.2.2-alpha.2', applyCompat: true })
  assert.strictEqual(inspected.appliedPatches?.updated, true, '0 代码阻断的插件应自动完成账本与 Peer 修补')
  assert.strictEqual(inspected.status, 'healthy', '修补后复检应恢复为 healthy')

  const updatedPkg = JSON.parse(fs.readFileSync(path.join(realPluginDir, 'package.json'), 'utf8'))
  assert.strictEqual(updatedPkg.peerDependencies['@deepseek-ai/dsh'], '^0.2.2-alpha.2')
  assert.strictEqual(updatedPkg.dsh.compatibility.dshReleases['0.2.2-alpha.2'], 'compatible')
  assert.ok(updatedPkg.dsh.compatibility.dsh.includes('^0.2.2-alpha.2'))

  // 写用户 package.json 前必须备份，且与 codemod / fix-peer-deps 用同一个
  // .pfa-backup/<时间戳>/ 约定——批量治理不能是唯一无法回档的自动修补入口。
  // 返回形状与 codemod / fix-peer-deps 统一为 { backupDir, backupFiles, backupRel }。
  const ap = inspected.appliedPatches
  assert.ok(ap?.backupDir, '--apply-compat 落盘应返回备份目录（绝对路径）')
  assert.ok(ap?.backupRel, '--apply-compat 落盘应返回备份目录（相对路径）')
  assert.deepStrictEqual(ap.backupFiles, ['package.json'], '备份文件列表应含 package.json')
  const backupPath = path.join(realPluginDir, ap.backupRel, 'package.json')
  assert.ok(fs.existsSync(backupPath), '备份文件应真实存在')
  const originalPkg = JSON.parse(fs.readFileSync(backupPath, 'utf8'))
  assert.strictEqual(originalPkg.peerDependencies['@deepseek-ai/dsh'], '^0.2.1-rc.1', '备份应是落盘前的原文')

  // 幂等验证：再次运行不应重复修改，也不该再生成第二份备份
  const second = applyCompatAndPeerPatch(realPluginDir, { targetVersion: '0.2.2-alpha.2' })
  assert.strictEqual(second.updated, false)
  assert.strictEqual(second.backupDir, '', '没改动时 backupDir 应是空串而不是 undefined')
  assert.deepStrictEqual(second.backupFiles, [], '没改动时 backupFiles 应是空数组')
})

test('checkBuild 三态：缺 package.json 是 N/A，带 BOM 的坏文件报 CORRUPTED 且点明 BOM', () => {
  const missing = tmpPluginDir('build-missing')
  assert.strictEqual(checkBuild(missing).status, 'N/A', '没有 package.json 是正常形态')


  const bom = tmpPluginDir('build-bom')
  // 带 BOM 且 JSON 本身也坏——这才是「解析失败」的形态；BOM + 合法 JSON 会被
  // package-json.mjs 剥掉 BOM 后正常读出，不该判 CORRUPTED。
  fs.writeFileSync(path.join(bom, 'package.json'), '\uFEFF{ not json')
  const r = checkBuild(bom)
  assert.strictEqual(r.ok, false)
  assert.strictEqual(r.status, 'CORRUPTED')
  assert.ok(/BOM/.test(r.reason), `坏文件的原因要点明 BOM，实际：${r.reason}`)

})

test('checkBuild：exports-only 入口按 Node 语义解析，已构建不误报 UNBUILT（2026-11-29 实录）', () => {
  // 10-27 在 quick-smoke 修过「只看 main，exports-only 包被报入口不存在」，入口解析
  // 收口到 scanner.resolveEntryFile。fleet 的 checkBuild 是后写的，又自带了一份旧语义，
  // 漏掉 exports["."] 的 import/require 分支——同一类误报换个调用点长回来。
  const dir = tmpPluginDir('build-exports-only')
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'p-exports-only', version: '1.0.0', type: 'module', exports: { '.': { import: './lib/a.mjs', require: './lib/a.cjs' } } }),
  )
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'export const a = 1\n')
  // 判据的两侧：产物没生成时必须仍判 UNBUILT
  assert.strictEqual(checkBuild(dir).status, BUILD_STATUS.UNBUILT, '有 src 没 lib 时应判 UNBUILT')
  fs.writeFileSync(path.join(dir, 'lib', 'a.mjs'), 'export const a = 1\n')
  const built = checkBuild(dir)
  assert.strictEqual(built.ok, true, '已构建的 exports-only 插件不该报 UNBUILT')
  assert.strictEqual(built.status, BUILD_STATUS.OK)
  assert.strictEqual(built.entryRel, 'lib/a.mjs', '入口应取 exports["."].import')

})

test('集群治理：auditCache 复用同目录同版本结果，且识别 DeepSeek Harness.app 运行态', async () => {
  const { discoverAllPlugins } = await import('../fleet-sweep.mjs')
  const dir = tmpPluginDir('fleet-cache')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p-cache', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export default {}')

  const cache = new Map()
  const first = inspectPlugin({ name: 'p-cache', dir, platform: 'web', state: 'ENABLED' }, { targetVersion: '0.2.2-rc.5', auditCache: cache })
  assert.strictEqual(cache.size, 1, '首次巡检应写入 auditCache')
  const second = inspectPlugin({ name: 'p-cache', dir, platform: 'desktop', state: 'DISABLED' }, { targetVersion: '0.2.2-rc.5', auditCache: cache })
  assert.strictEqual(second.score, first.score)
  assert.strictEqual(second.state, 'DISABLED', '复用审计结果时应保留各自条目元信息')

  const found = discoverAllPlugins([], {
    scanInstalled: true,
    scanWorkspace: false,
    envData: {
      dshDir: tmpPluginDir('mock-dsh-home'),
      runningProcesses: [{ command: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness' }],
      installedPlugins: [{ profile: 'desktop', patchEntries: ['- my-desktop-plugin'] }],
    },
  })
  assert.strictEqual(found.length, 1)
  assert.strictEqual(found[0].state, 'RUNNING', 'DeepSeek Harness.app 运行中应把 desktop profile 标为 RUNNING')
})

test('集群治理：工作区容器子目录（如 Deepseek/）下探发现、宿主日志异常关联与 asar 包集判定', async () => {
  const ws = tmpPluginDir('fleet-nested')
  const group = path.join(ws, 'Deepseek')
  const nestedPlugin = path.join(group, 'dsh-nested-demo')
  fs.mkdirSync(nestedPlugin, { recursive: true })
  fs.writeFileSync(
    path.join(nestedPlugin, 'package.json'),
    JSON.stringify({ name: 'dsh-nested-demo', version: '1.0.0', main: 'index.js', dsh: {} }),
  )
  fs.writeFileSync(
    path.join(nestedPlugin, 'index.js'),
    "import { foo } from '@deepseek-ai/dsh-asar-only'\nexport function apply() { return foo }\n",
  )

  const discovered = discoverPlugins([ws])
  assert.ok(discovered.includes(nestedPlugin), '应发现工作区分组子目录下的 DSH 插件')

  // 若走 npm 树会报不存在；走 asarPackages 时若包含该包则不误报，同时 logFailures 会标为 warning
  const inspected = inspectPlugin(
    { name: 'dsh-nested-demo', dir: nestedPlugin, platform: 'app', state: 'RUNNING', installed: true },
    {
      hostInfo: { location: tmpPluginDir('empty-npm-host'), version: '0.2.2-rc.5' },
      asarPackages: new Set(['@deepseek-ai/dsh-asar-only']),
      logFailures: new Map([['dsh-nested-demo', 'ERR_MODULE_NOT_FOUND']]),
    },
  )
  assert.strictEqual(inspected.healthStatus, 'warning')
  assert.ok(inspected.issues.some((i) => i.includes('宿主日志异常')), '应关联宿主日志异常')
})

test('seams：resolveGuideRoot 优先使用 harness-guides-branch 分支快照', async () => {
  const { resolveGuideRoot } = await import('../seams.mjs')
  const fakeCache = tmpPluginDir('seams-branch-cache')
  const oldTagGuide = path.join(fakeCache, 'harness-dsh-v0.2.1-rc.3', 'docs', 'upgrade-guide')
  const branchGuide = path.join(fakeCache, 'harness-guides-branch', 'docs', 'upgrade-guide')
  fs.mkdirSync(oldTagGuide, { recursive: true })
  fs.mkdirSync(branchGuide, { recursive: true })

  const prev = process.env.DSH_PFA_CACHE_DIR
  process.env.DSH_PFA_CACHE_DIR = fakeCache
  try {
    const res = resolveGuideRoot({ hostVersion: '0.2.2-rc.5' })
    assert.strictEqual(res.source, 'branch-snapshot')
    assert.strictEqual(res.root, branchGuide)
  } finally {
    if (prev === undefined) delete process.env.DSH_PFA_CACHE_DIR
    else process.env.DSH_PFA_CACHE_DIR = prev
  }
})

test('PR 基线守卫：识别 no-remote / ready / dirty / behind-upstream / npm-ahead 五态（零网络 bare 仓）', async () => {
  const { checkPrBaseline, PR_BASELINE_STATES } = await import('../lib/pr-gate.mjs')
  const { gitChildEnv } = await import('../lib/proc-env.mjs')
  const env = gitChildEnv().env
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  // 1. 非 git 目录 → no-remote
  const nonGit = tmpPluginDir('pr-nongit')
  assert.strictEqual(checkPrBaseline(nonGit).status, PR_BASELINE_STATES.NO_REMOTE)

  // 2. 本地 bare remote + clone（零网络）
  const bare = tmpPluginDir('pr-bare')
  fs.rmSync(bare, { recursive: true, force: true })
  fs.mkdirSync(bare, { recursive: true })
  execFileSync('git', ['init', '--bare', bare], { env, stdio: 'ignore' })

  const cloneA = tmpPluginDir('pr-clone-a')
  fs.rmSync(cloneA, { recursive: true, force: true })
  execFileSync('git', ['clone', bare, cloneA], { env, stdio: 'ignore' })
  git(cloneA, ['config', 'user.email', 'test@example.com'])
  git(cloneA, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(cloneA, 'package.json'), JSON.stringify({ name: 'pr-demo', version: '0.1.0', main: 'index.js' }))
  fs.writeFileSync(path.join(cloneA, 'index.js'), 'export default {}')
  git(cloneA, ['add', '.'])
  git(cloneA, ['commit', '-m', 'init'])
  git(cloneA, ['push', '-u', 'origin', 'HEAD'])

  // 2a. ready（npm 同版）
  const rReady = checkPrBaseline(cloneA, { npmVersionFetcher: () => '0.1.0' })
  assert.strictEqual(rReady.status, PR_BASELINE_STATES.READY)
  assert.strictEqual(rReady.ready, true)

  // 2b. npm-ahead（npm 有新版）
  const rNpmAhead = checkPrBaseline(cloneA, { npmVersionFetcher: () => '0.2.0' })
  assert.strictEqual(rNpmAhead.status, PR_BASELINE_STATES.NPM_AHEAD)
  assert.strictEqual(rNpmAhead.ready, false)

  // 2c. dirty（未提交改动）
  fs.writeFileSync(path.join(cloneA, 'index.js'), 'export default { dirty: true }')
  const rDirty = checkPrBaseline(cloneA, { npmVersionFetcher: () => '0.1.0' })
  assert.strictEqual(rDirty.status, PR_BASELINE_STATES.DIRTY)
  git(cloneA, ['checkout', '--', 'index.js'])

  // 2d. behind-upstream（另一份 clone 推了新提交）
  const cloneB = tmpPluginDir('pr-clone-b')
  fs.rmSync(cloneB, { recursive: true, force: true })
  execFileSync('git', ['clone', bare, cloneB], { env, stdio: 'ignore' })
  git(cloneB, ['config', 'user.email', 'test@example.com'])
  git(cloneB, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(cloneB, 'index.js'), 'export default { v: 2 }')
  git(cloneB, ['add', '.'])
  git(cloneB, ['commit', '-m', 'upstream update'])
  git(cloneB, ['push'])

  const rBehind = checkPrBaseline(cloneA, { npmVersionFetcher: () => '0.1.0' })
  assert.strictEqual(rBehind.status, PR_BASELINE_STATES.BEHIND_UPSTREAM)
  assert.strictEqual(rBehind.ready, false)
  assert.strictEqual(rBehind.action, 'git pull --ff-only')
})

test('fleet-sweep --pr-ready --offline --json：输出 prReadyPlugins 与 prBlockedPlugins', () => {
  const ws = tmpPluginDir('fleet-pr-ready')
  const p = path.join(ws, 'dsh-pr-dirty')
  fs.mkdirSync(p, { recursive: true })
  fs.writeFileSync(path.join(p, 'package.json'), JSON.stringify({ name: 'dsh-pr-dirty', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(p, 'index.js'), 'import x from "@deepseek-ai/dsh-nonexistent-pkg"; export default x')

  let stdout = ''
  try {
    stdout = execFileSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), ws, '--pr-ready', '--offline', '--json'], { encoding: 'utf8' })
  } catch (err) {
    stdout = err.stdout || ''
  }
  const report = JSON.parse(stdout)
  assert.strictEqual(report.prReadyCount, 0)
  assert.ok(Array.isArray(report.prReadyPlugins))
  assert.ok(Array.isArray(report.prBlockedPlugins))
  assert.ok(Array.isArray(report.upstreamUpdatablePlugins))
})

test('回归：APP asarPackages 缺失包必须真报 broken（消灭 exists/status 字段失配死代码）', () => {
  const dir = tmpPluginDir('asar-missing-pkg')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'asar-missing-demo', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), "import { x } from '@deepseek-ai/dsh-removed-in-asar'\nexport function apply() { return x }\n")

  const inspected = inspectPlugin(
    { name: 'asar-missing-demo', dir, platform: 'app', state: 'ENABLED', installed: true },
    {
      hostInfo: { location: tmpPluginDir('empty-host-asar'), version: '0.2.2-rc.5' },
      asarPackages: new Set(['@deepseek-ai/dsh-base']),
    },
  )
  assert.strictEqual(inspected.healthStatus, 'broken', 'asar 中不存在的套件包必须判 broken')
  assert.ok(inspected.highCount >= 1, '缺失套件包应产生 HIGH 阻断')
})

test('回归：asarPackages 跨边界退化成数组时审计不抛 TypeError（Set/数组结论一致）', () => {
  const makePlugin = () => {
    const dir = tmpPluginDir('asar-array-shape')
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'asar-array-demo', version: '1.0.0', main: 'index.js', dsh: {} }))
    fs.writeFileSync(path.join(dir, 'index.js'), "import { x } from '@deepseek-ai/dsh-not-in-asar'\nexport function apply() { return x }\n")
    return dir
  }
  const hostLocation = tmpPluginDir('empty-host-asar-array')
  const run = (asarPackages) => inspectPlugin(
    { name: 'asar-array-demo', dir: makePlugin(), platform: 'app', state: 'ENABLED', installed: true },
    { hostInfo: { location: hostLocation, version: '0.2.2-rc.5' }, asarPackages },
  )
  const asSet = run(new Set(['@deepseek-ai/dsh-base']))
  const asArray = run(['@deepseek-ai/dsh-base'])
  for (const [label, res] of [['Set', asSet], ['Array', asArray]]) {
    assert.ok(!res.issues.some((i) => String(i).includes('is not a function')), `${label} 形状不应抛成员判断异常：${JSON.stringify(res.issues)}`)
    assert.strictEqual(res.healthStatus, 'broken', `${label} 形状下真实缺失包仍应判 broken`)
    assert.ok(res.highCount >= 1, `${label} 形状下缺失包应产生 HIGH`)
  }
  assert.strictEqual(asArray.highCount, asSet.highCount, '两种集合形状的 HIGH 数量必须一致')
})

test('回归：fleet 工作线程收到数组形态 asarPackages 时回传正常审计而非线程内 CRITICAL', async () => {
  const { Worker } = await import('node:worker_threads')
  const dir = tmpPluginDir('asar-worker-array')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'asar-worker-demo', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), "import { x } from '@deepseek-ai/dsh-not-in-asar'\nexport function apply() { return x }\n")
  const hostLocation = tmpPluginDir('empty-host-asar-worker')
  const workerFile = path.join(SCRIPTS, 'lib', 'fleet-audit-worker.mjs')
  const msg = await new Promise((resolve, reject) => {
    const worker = new Worker(workerFile)
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('worker 超时')) }, 20000)
    worker.once('message', (m) => { clearTimeout(timer); worker.terminate(); resolve(m) })
    worker.once('error', (e) => { clearTimeout(timer); reject(e) })
    worker.postMessage({ id: 1, dir, hostInfo: { location: hostLocation, version: '0.2.2-rc.5', asarPackages: [] }, targetVersion: '0.2.2-rc.5', capabilities: null })
  })
  assert.strictEqual(msg.ok, true, `worker 不应把审计异常吞成结果：${msg.error || ''}`)
  assert.ok(!JSON.stringify(msg.audit || {}).includes('is not a function'), '审计结论里不应出现工具 TypeError')
})

test('fleet：审计器自身异常不伪装成插件 CRITICAL、不写持久缓存，看板标警告且明示未完成', () => {
  const dir = tmpPluginDir('audit-tool-failure')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'audit-failure-demo', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')

  const writes = []
  const auditCache = { get: () => undefined, set: (key, val) => writes.push([key, val]), stats: {} }
  const failure = auditToolFailure(new TypeError('boom: tool bug'))
  const res = inspectPluginItem(
    { name: 'audit-failure-demo', dir, profile: 'workspace', platform: 'core', state: 'WORKSPACE', installed: false },
    {
      hostInfo: { version: '0.3.0', location: tmpPluginDir('audit-failure-host') },
      auditCache,
      prefetched: { build: { ok: true, status: 'OK' }, audit: failure },
    },
  )

  assert.strictEqual(res.auditError, true)
  assert.strictEqual(res.score, null, '审计未完成不给 0 分伪装成最差插件')
  assert.strictEqual(res.criticalCount, 0)
  assert.strictEqual(res.highCount, 0)
  assert.strictEqual(res.mediumCount, 1)
  assert.strictEqual(res.healthStatus, 'warning')
  assert.ok(res.issues.some((i) => i.includes('审计未完成') && i.includes('不是插件问题')))
  assert.strictEqual(writes.length, 0, '异常审计结果不得写入持久缓存，避免工具修复后仍吃旧结论')
})

test('fleet：损坏/缺失 package.json 归因为插件清单问题，不伪装成审计器异常且允许缓存', () => {
  const hostInfo = { version: '0.3.0', location: tmpPluginDir('manifest-host') }
  const workspaceItem = (name, dir) => ({ name, dir, profile: 'workspace', platform: 'core', state: 'WORKSPACE', installed: false })

  // 非法 JSON：checkBuild 判 broken 并给解析原因；审计侧不再叠加“审计器自身异常”。
  const corrupt = tmpPluginDir('manifest-corrupt')
  fs.writeFileSync(path.join(corrupt, 'package.json'), '{not json')
  fs.writeFileSync(path.join(corrupt, 'index.js'), 'export default {}')
  const corruptCache = new Map()
  const corruptRes = inspectPluginItem(workspaceItem('corrupt-demo', corrupt), { hostInfo, auditCache: corruptCache })
  assert.ok(!corruptRes.auditError, '清单损坏是插件问题，不应标成审计工具异常')
  assert.equal(corruptRes.healthStatus, 'broken')
  assert.ok(corruptRes.issues.some((i) => String(i).includes('package.json')), `应给出清单解析原因：${JSON.stringify(corruptRes.issues)}`)
  assert.ok(!corruptRes.issues.some((i) => String(i).includes('审计未完成')), '不应再误报为审计器未完成')
  assert.equal(corruptCache.size, 1, '确定性清单结论应写 dir 缓存（修复后凭目录指纹失效）')

  // 缺失 package.json：checkBuild 按 N/A 放行，审计侧必须给 MEDIUM，不能让空目录假绿。
  const missing = tmpPluginDir('manifest-missing')
  const missingCache = new Map()
  const missingRes = inspectPluginItem(workspaceItem('missing-demo', missing), { hostInfo, auditCache: missingCache })
  assert.ok(!missingRes.auditError)
  assert.equal(missingRes.healthStatus, 'warning')
  assert.equal(missingRes.mediumCount, 1)
  assert.ok(missingRes.issues.some((i) => String(i).includes('缺少 package.json')), `实际：${JSON.stringify(missingRes.issues)}`)
  assert.equal(missingCache.size, 1)
})

test('回归：pkg 跨目录缓存只在内容同源时复用，同版本不同构建不串结论（2026-12-18 connector-hub 实录）', () => {
  const make = (label, body) => {
    const dir = tmpPluginDir(label)
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'same-ver-demo', version: '1.0.0', type: 'module', main: 'index.js' }))
    fs.writeFileSync(path.join(dir, 'index.js'), body)
    return dir
  }
  const dirA = make('pkg-content-a', 'export default {}\n')
  const dirC = make('pkg-content-c', 'export default {}\n')
  const dirB = make('pkg-content-b', 'await Promise.resolve()\nexport default {}\n')

  assert.equal(samePackageContent(dirA, dirC), true, '字节相同的不同副本应判同源')
  assert.equal(samePackageContent(dirA, dirB), false, '同版本但内容不同的构建不能判同源')
  assert.equal(samePackageContent(dirA, path.join(dirA, 'missing')), false, '一侧读不到时保守拒绝')
  assert.equal(samePackageContent('', dirA), false)
  assert.equal(samePackageContent(dirA, dirA), true, '同一目录直接同源')

  const cache = new Map()
  const opts = { targetVersion: '0.3.0-rc.4', hostInfo: { version: '0.3.0-rc.4' }, auditCache: cache }
  const item = (dir) => ({ name: 'same-ver-demo', dir, profile: 'web', platform: 'web', state: 'ENABLED', installed: true })

  const a = inspectPluginItem(item(dirA), opts)
  const c = inspectPluginItem(item(dirC), opts)
  const pkgKey = [...cache.keys()].find((k) => String(k).startsWith('pkg:'))
  assert.ok(pkgKey, 'installed 且版本稳定的插件应写 pkg 缓存')
  assert.equal(cache.get(pkgKey).sourceDir, dirA, '内容相同的副本复用 pkg 结论时不应覆盖源目录')
  assert.equal(c.score, a.score)

  const b = inspectPluginItem(item(dirB), opts)
  assert.ok(b.mediumCount > a.mediumCount, `不同构建必须独立审计并体现自身问题（A=${a.mediumCount} B=${b.mediumCount}）`)
  assert.equal(cache.get(pkgKey).sourceDir, dirB, '内容不同的目录审计后应以自身更新 pkg 源，避免后续继续借旧结论')
})

test('回归：.d.ts 声明文件里的值形态导入按编译期引用处理，不报运行时 HIGH（2026-12-18 实录）', () => {
  const dir = tmpPluginDir('dts-type-imports')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dts-import-demo', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  // 没有 import type 关键字：旧词法只按关键字分类，会把它当运行时强依赖扣 HIGH。
  fs.writeFileSync(
    path.join(dir, 'dist', 'gateway.d.ts'),
    "import SettingsForms, { type SettingsNamespace } from '@deepseek-ai/dsh-settings'\n"
      + "import { MissingType } from '@deepseek-ai/dsh-not-physically-present'\n"
      + 'export declare function gateway(): SettingsForms\n',
  )
  const hostLocation = tmpPluginDir('dts-host')
  fs.mkdirSync(path.join(hostLocation, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  fs.writeFileSync(path.join(hostLocation, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4' }))

  const report = auditPlugin(dir, { hostInfo: { location: hostLocation, version: '0.3.0-rc.4' } })
  const highTitles = report.findings.filter((f) => f.severity === 'HIGH').map((f) => f.title)
  assert.ok(!highTitles.some((t) => t.includes('dsh-settings')), `声明文件不应报运行时移除包 HIGH：${JSON.stringify(highTitles)}`)
  assert.ok(!highTitles.some((t) => t.includes('dsh-not-physically-present')), `声明文件不应报物理缺包 HIGH：${JSON.stringify(highTitles)}`)
  assert.ok(
    report.findings.some((f) => f.severity === 'INFO' && f.title.includes('dsh-settings')),
    '移除包的类型引用仍应给 INFO，提示 tsc 跟进，而不是直接消失',
  )

  // 同名导入出现在真实运行时 .js 里时 HIGH 必须照报，防止把类型豁免扩大成漏报。
  // 夹具没有 src/，存在 dist/ 时扫描根就是 dist/，运行时文件要放在同一扫描根内。
  fs.writeFileSync(path.join(dir, 'dist', 'runtime.js'), "import SettingsForms from '@deepseek-ai/dsh-settings'\nexport function apply() { return SettingsForms }\n")
  const runtimeReport = auditPlugin(dir, { hostInfo: { location: hostLocation, version: '0.3.0-rc.4' } })
  assert.ok(
    runtimeReport.findings.some((f) => f.severity === 'HIGH' && f.title.includes('dsh-settings')),
    '运行时文件中的强 import 不能被 .d.ts 豁免连带放过',
  )
})

test('回归：guide-sync fetchNpmMetadata 默认路径不抛 ReferenceError；seams 同版 tag 与分支并存时分支优先', async () => {
  const { fetchNpmMetadata } = await import('../guide-sync.mjs')
  const { resolveGuideRoot } = await import('../seams.mjs')
  const fakeCache = tmpPluginDir('guide-seams-reg')
  const sameTag = path.join(fakeCache, 'harness-dsh-v0.2.2-rc.5', 'docs', 'upgrade-guide')
  const branch = path.join(fakeCache, 'harness-guides-branch', 'docs', 'upgrade-guide')
  fs.mkdirSync(sameTag, { recursive: true })
  fs.mkdirSync(branch, { recursive: true })

  const prev = process.env.DSH_PFA_CACHE_DIR
  process.env.DSH_PFA_CACHE_DIR = fakeCache
  try {
    const meta = await fetchNpmMetadata({
      fetcher: async () => ({ ok: true, json: async () => ({ latest: '0.2.2-rc.5' }) }),
    })
    assert.strictEqual(meta['dist-tags'].latest, '0.2.2-rc.5')
    const rootRes = resolveGuideRoot({ hostVersion: '0.2.2-rc.5' })
    assert.strictEqual(rootRes.source, 'branch-snapshot', '同版本冻结 tag 与受管分支并存时必须优先分支快照')
    assert.strictEqual(rootRes.root, branch)
  } finally {
    if (prev === undefined) delete process.env.DSH_PFA_CACHE_DIR
    else process.env.DSH_PFA_CACHE_DIR = prev
  }
})

test('回归：pr-gate 支持 offline-clean、allowDirtyOnHead（本地适配后导出 PR）与 monorepo 子目录', async () => {
  const { checkPrBaseline, PR_BASELINE_STATES } = await import('../lib/pr-gate.mjs')
  const { gitChildEnv } = await import('../lib/proc-env.mjs')
  const env = gitChildEnv().env
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const bare = tmpPluginDir('pr-mono-bare')
  fs.rmSync(bare, { recursive: true, force: true })
  fs.mkdirSync(bare, { recursive: true })
  execFileSync('git', ['init', '--bare', bare], { env, stdio: 'ignore' })

  const mono = tmpPluginDir('pr-mono-ws')
  fs.rmSync(mono, { recursive: true, force: true })
  execFileSync('git', ['clone', bare, mono], { env, stdio: 'ignore' })
  git(mono, ['config', 'user.email', 'test@example.com'])
  git(mono, ['config', 'user.name', 'Test'])
  const sub = path.join(mono, 'packages', 'sub-plugin')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(sub, 'package.json'), JSON.stringify({ name: 'sub-plugin', version: '0.1.0', main: 'index.js' }))
  fs.writeFileSync(path.join(sub, 'index.js'), 'export default {}')
  git(mono, ['add', '.'])
  git(mono, ['commit', '-m', 'init'])
  git(mono, ['push', '-u', 'origin', 'HEAD'])

  const rOffline = checkPrBaseline(sub, { offline: true })
  assert.strictEqual(rOffline.status, PR_BASELINE_STATES.OFFLINE_CLEAN)
  assert.strictEqual(rOffline.ready, true)
  assert.strictEqual(rOffline.verifiedRemote, false)

  fs.writeFileSync(path.join(sub, 'index.js'), 'export default { adapted: true }')
  const rLocalAdapted = checkPrBaseline(sub, { allowDirtyOnHead: true, npmVersionFetcher: () => '0.1.0' })
  assert.strictEqual(rLocalAdapted.status, PR_BASELINE_STATES.READY_WITH_LOCAL_CHANGES)
  assert.strictEqual(rLocalAdapted.ready, true)
  assert.ok(rLocalAdapted.diffStat && rLocalAdapted.diffStat.includes('index.js'), '应附带 git diff --stat 摘要')
})

test('回归：log-doctor 识别 ERR_PACKAGE_PATH_NOT_EXPORTED 并对重复未激活条目去重计数；run-log doctor 识别历史日志', async () => {
  const { diagnoseLogs } = await import('../log-doctor.mjs')
  const { correlateRuns } = await import('../run-log.mjs')
  const { writeRunLog } = await import('../lib/runlog.mjs')
  const logsDir = tmpPluginDir('log-dedup-test')
  const runsDir = tmpPluginDir('runs-stale-test')
  const repeatedBlock = [
    'dsh: warning: 1 entry did not activate',
    'web-ui-agents (@demo/dsh-agents): failed to import: Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath \'./internal\' is not defined',
    '    at importModule (file:///x.js:1:1)',
  ].join('\n')
  const logFile = path.join(logsDir, 'dsh-web.log')
  fs.writeFileSync(logFile, `${repeatedBlock}\n${repeatedBlock}\n${repeatedBlock}\n`)
  // 设日志 mtime 为 1 小时前，模拟历史旧日志
  const past = new Date(Date.now() - 3600_000)
  fs.utimesSync(logFile, past, past)

  const diag = diagnoseLogs({ logsDir, limit: 5, crashDir: tmpPluginDir('empty-crash') })
  assert.ok(diag.signalSummary.some((s) => s.id === 'package-subpath-not-exported'), '应检出 ERR_PACKAGE_PATH_NOT_EXPORTED 信号')
  assert.strictEqual(diag.runs[0].inactiveEntries.length, 1, '相同未激活条目应去重为 1 条')
  assert.strictEqual(diag.runs[0].inactiveEntries[0].count, 3, '去重条目应保留重复次数 3')

  const startupFile = path.join(logsDir, 'startup-old.log')
  fs.writeFileSync(
    startupFile,
    "  dshVersion: '0.2.2',\n  error: StartupError\n  Failed plugins (1):\n    stale-demo (required)\n      Package: stale-demo\n      Error: boom\n",
  )
  fs.utimesSync(startupFile, past, past)

  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    writeRunLog({
      time: new Date().toISOString(),
      plugin: { name: 'stale-demo', version: '1.0.0', dir: runsDir },
      scan: { findingCount: 0, criticalOrHigh: 0 },
      audit: { overallScore: 100 },
    })
    const corr = correlateRuns({ logsDir, limit: 5 })
    const item = corr.plugins.find((p) => p.plugin === 'stale-demo')
    assert.strictEqual(item?.verdict, 'host-log-stale', '早于最近干净扫描的宿主失败日志应判 host-log-stale')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('回归：plugin-audit 静态拦截 exports 未公开子路径（P0），formatPrDraft 输出 Minimal 验证证据与分支指引', async () => {
  const { matchExportsSubpath } = await import('../lib/host-scope.mjs')
  const { formatPrDraft } = await import('../run-log.mjs')
  const { PR_BASELINE_STATES } = await import('../lib/pr-gate.mjs')

  assert.strictEqual(matchExportsSubpath({ '.': './index.js', './utils/*': './lib/utils/*.js', './internal': null }, './utils/a').exported, true)
  assert.strictEqual(matchExportsSubpath({ '.': './index.js', './internal': null }, './internal').exported, false)

  const hostRoot = tmpPluginDir('host-exports-test')
  const dshDir = path.join(hostRoot, 'node_modules', '@deepseek-ai', 'dsh')
  const subPkgDir = path.join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-subagent')
  fs.mkdirSync(subPkgDir, { recursive: true })
  fs.writeFileSync(path.join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  fs.writeFileSync(
    path.join(subPkgDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-subagent', version: '0.2.2-rc.5', exports: { '.': './lib/index.js', './types': './lib/types.js' } }),
  )

  const pluginDir = tmpPluginDir('plugin-bad-subpath')
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'bad-subpath-plugin', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(
    path.join(pluginDir, 'index.js'),
    "import { x } from '@deepseek-ai/dsh-subagent/internal'\nimport { y } from '@deepseek-ai/dsh-subagent/types'\nexport function apply() { return [x, y] }\n",
  )

  const report = auditPlugin(pluginDir, { hostInfo: { location: dshDir, version: '0.2.2-rc.5' } })
  const bad = report.findings.find((f) => f.title.includes('@deepseek-ai/dsh-subagent/internal'))
  const ok = report.findings.find((f) => f.title.includes('@deepseek-ai/dsh-subagent/types'))
  assert.ok(bad && bad.priority === 'P0', '未公开子路径 ./internal 必须报 P0')
  assert.ok(!ok, '已公开子路径 ./types 不应误报')

  const draft = formatPrDraft(
    {
      plugin: { name: 'bad-subpath-plugin', version: '1.0.0' },
      host: { version: '0.2.2-rc.5' },
      window: { local: '0.2.1', target: '0.2.2-rc.5' },
      tool: { version: '0.4.4' },
      scan: { findingCount: 0, findings: [] },
      smoke: { success: true },
      typecheck: { status: 'ok' },
      audit: { overallScore: 100 },
    },
    { baseline: { status: PR_BASELINE_STATES.READY_WITH_LOCAL_CHANGES, ready: true, localHead: 'abcdef1234567', diffStat: ' index.js | 2 +-\n' } },
  )
  assert.ok(draft.includes('验证证据（Minimal 兼容闭环）'), 'PR 草稿应包含 Minimal 验证证据表')
  assert.ok(draft.includes('git checkout -b fix/dsh-0.2.2-rc.5-compat'), 'PR 草稿应包含 Minimal 分支创建指引')
})

test('回归：types-diff 零依赖 npm tarball 签名提取（extractSignatureFromTarballBuffer）', async () => {
  const zlib = await import('node:zlib')
  const { extractSignatureFromTarballBuffer } = await import('../lib/types-diff.mjs')

  // 构造标准 512 字节 POSIX ustar 头 + 内容块
  const makeTarEntry = (name, text) => {
    const body = Buffer.from(text, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'utf8')
    header.write('0000000\0', 108, 8, 'utf8')
    header.write('0000000\0', 116, 8, 'utf8')
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
    header.write('00000000000\0', 136, 12, 'utf8')
    header.write('        ', 148, 8, 'utf8')
    header.write('0', 156, 1, 'utf8')
    header.write('ustar\0', 257, 6, 'utf8')
    header.write('00', 263, 2, 'utf8')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += header[i]
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
    const pad = Buffer.alloc((512 - (body.length % 512)) % 512, 0)
    return Buffer.concat([header, body, pad])
  }

  const tar = Buffer.concat([
    makeTarEntry('package/package.json', JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.2.2-rc.3',
      types: './lib/index.d.ts',
      exports: { '.': './lib/index.js', './client': './lib/client.js' },
    })),
    makeTarEntry('package/lib/index.d.ts', 'export declare function createHost(): void;\nexport interface HostConfig {}\n'),
    Buffer.alloc(1024, 0),
  ])
  const sig = extractSignatureFromTarballBuffer(zlib.gzipSync(tar))
  assert.strictEqual(sig.version, '0.2.2-rc.3')
  const pkgSig = sig.packages['@deepseek-ai/dsh']
  assert.deepStrictEqual(pkgSig.subpaths, ['.', './client'])
  assert.ok(pkgSig.symbols.some((s) => s.name === 'createHost'))
  assert.ok(pkgSig.symbols.some((s) => s.name === 'HostConfig'))
})

test('集群治理：卸载残留不再假绿（2026-11-21 实测回归：dir=null 旧实现硬造 overallScore:100 健康分）', () => {
  // profile 已声明但目录解析不到 → WARNING + 写明原因，分数 n/a 而不是伪造的 100
  const residual = inspectPlugin({
    sourceType: 'INSTALLED',
    name: 'dsh-gone',
    dir: null,
    profile: 'desktop',
    platform: 'core',
    state: LIFECYCLE_STATE.ENABLED,
    installed: true,
  }, { targetVersion: '0.2.2-alpha.2' })
  assert.strictEqual(residual.healthStatus, 'warning', `卸载残留应降为 warning: ${residual.healthStatus}`)
  assert.strictEqual(residual.score, null, `无法体检不该有分数: ${residual.score}`)
  assert.ok(residual.issues.some((i) => i.includes('目录未解析')), `issues 应写明目录未解析: ${JSON.stringify(residual.issues)}`)
  assert.strictEqual(residual.unloadResidual, true, '结果应带 unloadResidual 标记')

  // @deepseek-ai/* 宿主内置条目 dir=null 是常态（宿主自带模块），不算残留
  const builtin = inspectPlugin({
    sourceType: 'INSTALLED',
    name: '@deepseek-ai/dsh-builtin',
    dir: null,
    profile: 'desktop',
    platform: 'core',
    state: LIFECYCLE_STATE.ENABLED,
    installed: true,
  }, { targetVersion: '0.2.2-alpha.2' })
  assert.strictEqual(builtin.healthStatus, 'healthy', `宿主内置不该算残留: ${builtin.healthStatus}`)
  assert.strictEqual(builtin.score, null, '宿主内置不做体检，分数 n/a 而不是伪造')
  assert.strictEqual(builtin.hostBundled, true, '应带 hostBundled 标记')
})

const realEq = (a, b) => {
  const canon = (p) => {
    try { return fs.realpathSync(p) } catch { return p }
  }
  return canon(a) === canon(b)
}

test('目录解析：条目 id 与包名不同名时段边界后缀反查（2026-11-21 实测回归：id: turn-guard ↔ 包 dsh-turn-guard）', () => {
  const home = tmpPluginDir('pfa-home-index')
  const nm = path.join(home, 'profiles', 'desktop', 'node_modules', 'dsh-turn-guard')
  fs.mkdirSync(nm, { recursive: true })
  fs.writeFileSync(path.join(nm, 'package.json'), JSON.stringify({ name: 'dsh-turn-guard', version: '0.1.0' }))
  // 精确名落空 → 后缀段匹配命中 dsh-turn-guard
  assert.ok(realEq(resolveInstalledPluginDir('turn-guard', 'desktop', home), nm), '后缀反查应命中 dsh-turn-guard')
  // 同名段最短者胜（dsh-x 优先于 x-dsh-x 一类长名）
  const longNm = path.join(home, 'profiles', 'desktop', 'node_modules', 'pkg-dsh-turn-guard')
  fs.mkdirSync(longNm, { recursive: true })
  fs.writeFileSync(path.join(longNm, 'package.json'), JSON.stringify({ name: 'pkg-dsh-turn-guard', version: '0.1.0' }))
  assert.ok(realEq(resolveInstalledPluginDir('turn-guard', 'desktop', home), nm), '应取最短匹配')
  assert.ok(realEq(resolveInstalledPluginDir('dsh-turn-guard', 'desktop', home), nm), '精确包名优先')
})

test('目录解析：~/.dsh/plugins/<名> 自有插件区候选（2026-11-21 实测形态：workbuddy-image）', () => {
  const home = tmpPluginDir('pfa-home-plugins')
  const dir = path.join(home, 'plugins', 'workbuddy-image')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'workbuddy-image', version: '0.2.0' }))
  assert.ok(realEq(resolveInstalledPluginDir('workbuddy-image', 'desktop', home), dir))
})

test('目录解析：完全找不到时返回 null（诚实未解析，不猜路径）', () => {
  const home = tmpPluginDir('pfa-home-empty')
  assert.strictEqual(resolveInstalledPluginDir('session-digger', 'desktop', home), null)
  assert.strictEqual(resolveInstalledPluginDir('', 'desktop', home), null)
})

// ── 宿主日志 × 发现面（2026-11-21 盲区收口）────────────────────────────────

const FAILED_IMPORT_LOG = `{
  dshVersion: '0.2.2-rc.5',
  profile: 'web',
  error: StartupError: dsh: startup failed: 3 plugins did not activate

  Failed plugins (3):
    web-ui-agents
      Package: @linxin666/dsh-agents
      failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-error' imported from /x/dsh-llm/lib/index.js
          at resolveSync (node:internal/modules/esm/loader:766:56)
    llm (required)
      Package: @deepseek-ai/dsh-llm
      failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-error' imported from /x/dsh-llm/lib/index.js
          at resolveSync (node:internal/modules/esm/loader:766:56)
    plugin-manager
      Package: @deepseek-ai/dsh-plugin-manager
      Error: cannot get property "webServer" without inject
      at auditStartupEntries (file:///x.js:1:1) {
    [stack]: [Getter/Setter],
    [message]: 'dsh: startup failed: 3 plugins did not activate\n'
  }
}`

test('宿主日志解析：failed to import 行不当插件名（2026-11-21 实录：202 条一半是垃圾块、真实插件 package 字段丢失）', () => {
  const parsed = parseStartupLog(FAILED_IMPORT_LOG)
  const plugins = parsed.failedPlugins.map((f) => f.plugin)
  assert.strictEqual(parsed.failedPlugins.length, 3, `应恰好 3 条不含垃圾块: ${JSON.stringify(plugins)}`)
  const agents = parsed.failedPlugins.find((f) => f.plugin === 'web-ui-agents')
  assert.ok(agents, 'web-ui-agents 条目应在')
  assert.strictEqual(agents.package, '@linxin666/dsh-agents', 'Package 行应挂在正确条目上')
  assert.match(agents.error, /ERR_MODULE_NOT_FOUND/, 'failed to import 原文应进 error 字段')
  assert.ok(parsed.failedPlugins.every((f) => !f.plugin.startsWith('failed to import')), '错误行不能被当成插件名')
})

test('发现面收口：宿主日志点名、patch 条目没有的插件补成 HOST-LOG 项（2026-11-21 dsh-agents 盲区回归）', () => {
  const home = tmpPluginDir('pfa-home-hostlog')
  // 包体装在 profiles/web/node_modules，但没有任何 patch 条目指向它
  const dir = path.join(home, 'profiles', 'web', 'node_modules', '@linxin666', 'dsh-agents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: '@linxin666/dsh-agents', version: '0.3.0', main: 'index.js' }),
  )
  fs.writeFileSync(path.join(dir, 'index.js'), 'export default {}')
  const runs = [
    {
      failedPlugins: [
        { plugin: 'web-ui-agents', package: '@linxin666/dsh-agents', error: 'failed to import: ERR_MODULE_NOT_FOUND' },
        // 宿主自带模块：不进发现面（与内置过滤同一口径）
        { plugin: 'llm', package: '@deepseek-ai/dsh-llm', error: 'failed to import: ERR_MODULE_NOT_FOUND' },
      ],
      inactiveEntries: [],
    },
  ]
  const rawList = [{ sourceType: 'INSTALLED', name: 'dsh-existing', dir: null, profile: 'web', platform: 'web', state: LIFECYCLE_STATE.ENABLED, installed: true }]
  const items = discoverHostLogOnlyPlugins(runs, rawList, { dshHome: home, profiles: ['web'] })
  assert.strictEqual(items.length, 1, `只补宿主日志点名且不在清单里的: ${JSON.stringify(items.map((i) => i.name))}`)
  assert.strictEqual(items[0].name, '@linxin666/dsh-agents')
  assert.strictEqual(items[0].sourceType, 'HOST-LOG')
  assert.strictEqual(items[0].platform, 'web', '按解析到的 profile 推平台')
  assert.ok(items[0].dir, '包体在约定路径下应解析到目录，交 inspectPluginItem 真审计')

  // 名字不同名、目录同一（宿主按包名点名、patch 按挂载名）：不重复上榜
  const aliasDir = path.join(home, 'profiles', 'web', 'node_modules', 'dsh-suggestion-chips')
  fs.symlinkSync(dir, aliasDir, 'dir')
  const withAlias = [
    ...rawList,
    { sourceType: 'INSTALLED', name: 'dsh-suggestion-chips', dir: aliasDir, profile: 'web', platform: 'web', state: LIFECYCLE_STATE.ENABLED, installed: true },
  ]
  const items2 = discoverHostLogOnlyPlugins(
    [{ failedPlugins: [{ plugin: 'x', package: 'dsh-suggestion-chips', error: 'boom' }], inactiveEntries: [] }],
    withAlias,
    { dshHome: home, profiles: ['web'] },
  )
  assert.deepStrictEqual(items2, [], `目录同一性去重（日志点名 ↔ patch 挂载名不同名）: ${JSON.stringify(items2.map((i) => i.name))}`)
})

test('discoverPlugins：工作区扫描跳过 tmp 与 fixtures 测试夹具目录', () => {
  const ws = tmpPluginDir('fleet-skip-tmp')
  const realDir = path.join(ws, 'my-plugin')
  const tmpEval = path.join(ws, 'tmp', 'eval-plugin')
  const fixtureDir = path.join(ws, 'fixtures', 'bad-plugin')
  for (const d of [realDir, tmpEval, fixtureDir]) {
    fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: path.basename(d), version: '1.0.0', dsh: {} }))
  }
  const found = discoverPlugins([ws])
  assert.ok(found.includes(realDir), '正常插件目录应被发现')
  assert.ok(!found.includes(tmpEval), 'tmp/ 下的测试夹具不得混入工作区扫描')
  assert.ok(!found.includes(fixtureDir), 'fixtures/ 下的夹具不得混入工作区扫描')
})

test('fix-peer-deps --installed：过滤核心库 schemastery 等非 DSH 插件传递依赖', () => {
  const fakeProfiles = tmpPluginDir('fix-peer-filter-profiles')
  const nm = path.join(fakeProfiles, 'web', 'node_modules')
  const coreLib = path.join(nm, 'schemastery')
  const pluginDir = path.join(nm, 'dsh-sample-plugin')
  fs.mkdirSync(coreLib, { recursive: true })
  fs.mkdirSync(pluginDir, { recursive: true })
  fs.writeFileSync(
    path.join(coreLib, 'package.json'),
    JSON.stringify({ name: 'schemastery', version: '3.19.0', dependencies: { cosmokit: '^1.8.1' } }),
  )
  fs.writeFileSync(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({ name: 'dsh-sample-plugin', version: '1.0.0', dsh: {}, dependencies: { '@deepseek-ai/schemastery': '^3.19.0' } }),
  )

  let stdout = ''
  try {
    stdout = execFileSync(process.execPath, [path.join(SCRIPTS, 'fix-peer-deps.mjs'), '--installed', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_PFA_PROFILES_ROOT: fakeProfiles },
    })
  } catch (err) {
    stdout = err.stdout || ''
  }
  const parsed = JSON.parse(stdout)
  assert.strictEqual(parsed.fixable, 1, '仅应命中真正的 DSH 插件')
  assert.strictEqual(parsed.results[0].name, 'dsh-sample-plugin')
})

test('回归：git status 读不到时不给「工作区干净」，判 worktree-unknown 且不 ready', async () => {
  const { checkPrBaseline, PR_BASELINE_STATES } = await import('../lib/pr-gate.mjs')
  const { gitChildEnv } = await import('../lib/proc-env.mjs')
  const env = gitChildEnv().env
  const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

  const bare = tmpPluginDir('pr-lock-bare')
  fs.rmSync(bare, { recursive: true, force: true })
  fs.mkdirSync(bare, { recursive: true })
  execFileSync('git', ['init', '--bare', bare], { env, stdio: 'ignore' })

  const clone = tmpPluginDir('pr-lock-clone')
  fs.rmSync(clone, { recursive: true, force: true })
  execFileSync('git', ['clone', bare, clone], { env, stdio: 'ignore' })
  git(clone, ['config', 'user.email', 'test@example.com'])
  git(clone, ['config', 'user.name', 'Test'])
  fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ name: 'pr-lock', version: '0.1.0', main: 'index.js' }))
  git(clone, ['add', '.'])
  git(clone, ['commit', '-m', 'init'])
  git(clone, ['push', '-u', 'origin', 'HEAD'])

  // 先确认同一份仓库在干净时给 ready，证明后面变化只来自 index.lock
  assert.strictEqual(checkPrBaseline(clone, { npmVersionFetcher: () => '0.1.0' }).status, PR_BASELINE_STATES.READY)

  // 制造「工作区状态读不到」：索引损坏时 git status 直接 fatal，remote 与 HEAD 仍可读
  fs.writeFileSync(path.join(clone, '.git', 'index'), 'garbage-not-an-index')
  const r = checkPrBaseline(clone, { npmVersionFetcher: () => '0.1.0' })
  assert.strictEqual(r.status, PR_BASELINE_STATES.WORKTREE_UNKNOWN, '读不到工作区状态不能判 ready')
  assert.strictEqual(r.ready, false, '读不到工作区状态不能给 ready')
  assert.match(r.reason, /git status/)

  // 离线模式同样不能退化成 offline-clean
  const off = checkPrBaseline(clone, { offline: true })
  assert.strictEqual(off.status, PR_BASELINE_STATES.WORKTREE_UNKNOWN)
  assert.strictEqual(off.ready, false)
})

test('fleet 缓存：指纹截断（>4000 文件）时不读磁盘缓存，排序靠后的改动不能吃过期结论（2026-12-18 四态收口残留）', () => {
  // 构造 >4000 文件的插件：指纹必然截断（后缀 :t）。先跑一轮让它把「干净」结论写进磁盘缓存，
  // 再引入一个排序靠后的新文件（globalThis 旁路，audit 必扣分），第二轮必须重新审计出扣分，
  // 而不是把缓存里的 100 分当成本轮结果。修复前：指纹对靠后文件不可见，第二轮仍是缓存旧结论。
  const ws = tmpPluginDir('fleet-trunc-ws')
  const dir = path.join(ws, 'p-trunc')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p-trunc', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "p-trunc"\nexport function apply() {}\n')
  for (let i = 0; i < 4050; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.js`), `export const v${i} = ${i}\n`)
  const cacheDir = tmpPluginDir('fleet-trunc-cache')
  const env = { ...process.env, DSH_PFA_CACHE_DIR: cacheDir, DSH_PFA_RUNS_DIR: cacheDir }
  // fleet 有 broken 时退出码 2（本仓既有口径），execFileSync 会抛——按既有先例从 err.stdout 取报告。
  const runFleet = () => {
    try { return JSON.parse(execFileSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), ws, '--json'], { encoding: 'utf8', env })) }
    catch (err) { return JSON.parse(err.stdout || '') }
  }
  const first = runFleet()
  assert.strictEqual(first.total, 1)
  assert.strictEqual(first.plugins[0].auditCached ?? null, null, '首轮应为现算（无磁盘缓存可读）')
  // set 守卫单独钉住：首轮算完后磁盘缓存里不得有该插件的条目（截断条目不落盘）。
  // 若 set 守卫被摘掉，这里会多出一条 fp 以 :t 结尾的记录；文件都不存在（全程未落盘）同样通过。
  const cachePathAfterFirst = path.join(cacheDir, 'fleet-audit-v4.json')
  const diskEntriesAfterFirst = fs.existsSync(cachePathAfterFirst) ? (JSON.parse(fs.readFileSync(cachePathAfterFirst, 'utf8')).entries || {}) : {}
  const truncEntry = Object.entries(diskEntriesAfterFirst).find(([, v]) => String(v.fp || '').endsWith(':t'))
  assert.ok(!truncEntry, `截断条目不得落盘（set 守卫），实得 ${JSON.stringify(truncEntry)}`)
  // 排序靠后的新文件：audit 的共享状态检查会命中 globalThis 赋值并扣分。
  // 截断条目在写入时就不落盘（set 守卫），第二轮表现为 miss 而非 invalidated——两者都拒绝给出过期结论；
  // 修复前 set 会落盘且 get 按相等指纹命中，第二轮吃到 100 分旧结论。
  fs.writeFileSync(path.join(dir, 'zz-late.js'), 'globalThis.__pfaTruncProbe = 1\nexport const late = 1\n')
  const second = runFleet()
  assert.strictEqual(second.plugins[0].auditCached ?? null, null, `截断插件第二轮不得吃磁盘缓存，实得 stats=${JSON.stringify(second.cache)}`)
  assert.ok(second.plugins[0].score < 100, `第二轮必须现算出扣分结论，实得 score=${second.plugins[0].score}（缓存假绿）`)
})

test('fleet 缓存：预置截断指纹旧条目时 get 守卫拒绝命中（与 set 守卫隔离钉住）', () => {
  // 存量磁盘缓存里可能躺着修复前写入的截断条目（fp 以 :t 结尾）：get 必须拒绝它，
  // 否则只要 set 守卫在、get 守卫被摘，旧条目仍会被当成本轮结论。
  // 隔离构造（关键在指纹逐字相等）：用真截断插件（>4000 文件），先算它当前的截断指纹，
  // 再把同值指纹与旧的 100 分审计结果预置进磁盘缓存。此时相等比较必过、截断判定是唯一拒绝理由——
  // get 守卫被摘时必然吃到旧 100 分（auditCached=true），只有它在时才现算出扣分。
  // 若预置指纹与现算差一个字符（如 f/t 尾巴不同），失活由相等比较完成，测不到截断判定本身。
  const ws = tmpPluginDir('fleet-truncget-ws')
  const dir = path.join(ws, 'p-truncget')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p-truncget', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const name = "p-truncget"\nexport function apply() {}\nglobalThis.__pfaTruncGetProbe = 1\n')
  for (let i = 0; i < 4050; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.js`), `export const v${i} = ${i}\n`)
  const cacheDir = tmpPluginDir('fleet-truncget-cache')
  const env = { ...process.env, DSH_PFA_CACHE_DIR: cacheDir, DSH_PFA_RUNS_DIR: cacheDir }
  const runFleet = () => {
    try { return JSON.parse(execFileSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), ws, '--json'], { encoding: 'utf8', env })) }
    catch (err) { return JSON.parse(err.stdout || '') }
  }
  const fpNow = dirFingerprint(dir)
  assert.ok(fpNow && fpNow.endsWith(':t'), `真截断插件指纹必须截断，实得 ${fpNow}`)
  // 预置旧条目：指纹与现算逐字相等（同为截断指纹），审计结果是旧的 100 分干净结论。
  // envStamp 需与运行时一致：首轮空跑拿到真实 stamp 与 targetVersion 后按真实 key 形状写入
  // （dirKey = `${dir}\0${effectiveTarget}\0npm`，见 inspectPluginItem），再跑第二轮。
  const first = runFleet()
  assert.ok(first.plugins[0].score < 100, '前提：现算必扣分（globalThis 旁路）')
  const cacheFile = path.join(cacheDir, 'fleet-audit-v4.json')
  // 截断条目全程不落盘时缓存文件可能从未生成：以首轮报告的 envStamp 同源盘面起步（entries 空），
  // 随后按真实 key 形状补预置条目，第二轮子进程按同一 envStamp 读盘即命中判定。
  const seeded = first.cache ? null : null
  void seeded
  if (!fs.existsSync(cacheFile)) {
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(cacheFile, JSON.stringify({ envStamp: `${JSON.parse(fs.readFileSync(path.join(SCRIPTS, '..', 'package.json'), 'utf8')).version}\0${first.hostVersion || ''}\0${first.desktopHostVersion || ''}`, entries: {} }))
  }
  const disk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  const staleKey = Object.keys(disk.entries || {}).find((k) => k.includes('p-truncget'))
  assert.ok(!staleKey, `前提：set 守卫下截断条目不应落盘，实得 keys=${Object.keys(disk.entries || {})}`)
  const presetKey = `${dir}\0${first.targetVersion || ''}\0npm`
  disk.entries[presetKey] = { fp: fpNow, build: { ok: true, status: 'OK' }, audit: { overallScore: 100, scores: { performance: 100, resilience: 100, contextBudget: 100, lifecycle: 100, standards: 100 }, findings: [], peerPatch: [], compatPatch: [] } }
  fs.writeFileSync(cacheFile, JSON.stringify(disk))
  assert.strictEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).entries[presetKey].fp, fpNow, '预置指纹须与现算逐字相等（隔离前提）')
  const second = runFleet()
  assert.strictEqual(second.plugins[0].auditCached ?? null, null, `截断指纹旧条目不得命中（get 守卫），实得 stats=${JSON.stringify(second.cache)}`)
  assert.ok(second.plugins[0].score < 100, `必须现算出扣分，实得 score=${second.plugins[0].score}（吃旧缓存假绿）`)
})

// ---- 2026-12-19 实机误报收口：以下用例钉住五处此前无断言覆盖的缺陷，出处见 references/incident-ledger.md 同日条目 ----

const logRun = (file, meta, extra = {}) => ({
  file, mtimeMs: Date.parse(meta?.timestamp || '') || 0, isStartup: /^startup-/.test(file), meta,
  failedPlugins: [], inactiveEntries: [], skippedBundles: [], ...extra,
})
const failed = (n, pkg, error) => Array.from({ length: n }, () => ({ package: pkg, plugin: pkg, error }))

test('巡检日志关联：旧启动、旧宿主与轮转备份日志里的失败不挂到现装插件上', () => {
  const live = logRun('dsh-web.log', null, { failedPlugins: failed(1, 'dsh-live-fail', 'live boot failure') })
  const newest = logRun('startup-2026-12-15.log', { timestamp: '2026-12-15T01:04:51.052Z', dshVersion: '0.3.0-rc.4', profile: 'web' }, { failedPlugins: failed(1, 'dsh-now', 'current boot failure') })
  const olderBoot = logRun('startup-2026-12-01.log', { timestamp: '2026-12-01T00:00:00.000Z', dshVersion: '0.3.0-rc.4', profile: 'web' }, { failedPlugins: failed(1, 'dsh-old-boot', 'superseded') })
  // 2026-11-11 实录：宿主自身安装损坏，一百多个官方与第三方插件全部 import 失败，曾被挂到 9 个正常运行的插件头上
  const brokenHostInstall = logRun('startup-2026-11-11.log', { timestamp: '2026-11-11T16:32:48.613Z', dshVersion: '0.2.2-rc.2', profile: 'web' }, { failedPlugins: failed(101, 'dsh-host-broken', "Cannot find package '@deepseek-ai/dsh-error'") })
  const backup = logRun('dsh-web.log.bak-20261212', null, { skippedBundles: [{ package: 'dsh-bak', error: 'skipped long ago' }] })
  const noMeta = logRun('startup-2026-10-01.log', null, { failedPlugins: failed(1, 'dsh-nometa', 'unverifiable boot') })

  const r = dropStaleLogRuns([live, newest, olderBoot, brokenHostInstall, backup, noMeta], { hostVersion: '0.3.0-rc.4', desktopHostVersion: '0.3.0-rc.2' })
  assert.deepStrictEqual(r.kept.map((x) => x.file), ['dsh-web.log', 'startup-2026-12-15.log', 'startup-2026-10-01.log'])
  assert.deepStrictEqual(r.stale.map((x) => [x.file, x.entries]), [
    ['startup-2026-12-01.log', 1],
    ['startup-2026-11-11.log', 101],
    ['dsh-web.log.bak-20261212', 1],
  ], '被丢弃的日志与条数要如实返回，看板据此披露')
  assert.match(r.stale[0].reason, /更新的启动日志/)
  assert.match(r.stale[2].reason, /轮转或备份/)
  assert.strictEqual(r.unverified, 1, '读不到 meta 的启动日志保留并计数：不因为读不到就丢证据')
})

test('巡检日志关联：最新启动日志跑在旧宿主上按版本丢弃，桌面 profile 对桌面宿主版本核对', () => {
  const webOldHost = logRun('startup-2026-12-15.log', { timestamp: '2026-12-15T01:04:51.052Z', dshVersion: '0.3.0-rc.2', profile: 'web' }, { failedPlugins: failed(1, 'dsh-web-fail', 'EADDRINUSE') })
  const desktopCurrent = logRun('startup-desktop.log', { timestamp: '2026-12-16T00:00:00.000Z', dshVersion: '0.3.0-rc.2', profile: 'desktop' }, { failedPlugins: failed(1, 'dsh-desk-fail', 'desktop boot failure') })
  const r = dropStaleLogRuns([webOldHost, desktopCurrent], { hostVersion: '0.3.0-rc.4', desktopHostVersion: '0.3.0-rc.2' })
  assert.deepStrictEqual(r.kept.map((x) => x.file), ['startup-desktop.log'])
  assert.match(r.stale[0].reason, /启动时宿主 0\.3\.0-rc\.2，当前宿主 0\.3\.0-rc\.4/)
  // 当前宿主版本未知时不按版本丢：没有对照物就不能断言旧
  const unknownHost = dropStaleLogRuns([webOldHost], { hostVersion: null, desktopHostVersion: null })
  assert.deepStrictEqual(unknownHost.kept.map((x) => x.file), ['startup-2026-12-15.log'])
})

test('巡检日志来源：「宿主日志异常」注明是哪次启动、哪个宿主版本', () => {
  const dir = tmpPluginDir('fleet-log-source')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-log-source-demo', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
  const boot = { isStartup: true, file: 'startup-2026-11-22.log', meta: { timestamp: '2026-11-22T12:09:18.587Z', dshVersion: '0.2.3-alpha.2' } }
  assert.strictEqual(bootLabel(boot), '启动于 2026-11-22T12:09:18.587Z，宿主 0.2.3-alpha.2')
  assert.strictEqual(bootLabel({ isStartup: false, file: 'dsh-web.log' }), 'dsh-web.log 最近一次启动')
  assert.match(bootLabel({ isStartup: true, file: 'startup-x.log', meta: null }), /读不到宿主版本/)

  const hit = { message: 'cannot get property "root" without inject', source: bootLabel(boot) }
  const item = { name: 'dsh-log-source-demo', dir, profile: 'web', platform: 'web', state: LIFECYCLE_STATE.ENABLED, installed: true }
  const inspected = inspectPlugin(item, { logFailures: new Map([['dsh-log-source-demo', hit]]) })
  assert.ok(
    inspected.issues.includes('宿主日志异常（启动于 2026-11-22T12:09:18.587Z，宿主 0.2.3-alpha.2）: cannot get property "root" without inject'),
    `实得 ${JSON.stringify(inspected.issues)}`,
  )
  assert.strictEqual(inspected.healthStatus, HEALTH_STATUS.WARNING)
  // 字符串形态的旧接口照旧可用（既有调用方与用例传的是字符串）
  const legacy = inspectPlugin(item, { logFailures: new Map([['dsh-log-source-demo', 'plain failure']]) })
  assert.ok(legacy.issues.includes('宿主日志异常: plain failure'))
})

test('巡检计数：没体检的条目不算健康，四类互斥加总等于总数；看板不把没审过写成正常健康', () => {
  const items = [
    { score: 100, issues: [], healthStatus: HEALTH_STATUS.HEALTHY },
    { score: null, issues: [], healthStatus: HEALTH_STATUS.HEALTHY, hostBundled: true },
    { score: 96, issues: ['x'], healthStatus: HEALTH_STATUS.WARNING },
    { score: null, issues: ['目录未解析'], healthStatus: HEALTH_STATUS.WARNING },
    { score: 73, issues: ['y'], healthStatus: HEALTH_STATUS.BROKEN },
  ]
  const counts = countHealth(items)
  assert.deepStrictEqual(counts, { total: 5, unaudited: 1, healthy: 1, warning: 2, broken: 1 })
  assert.strictEqual(counts.healthy + counts.warning + counts.broken + counts.unaudited, counts.total)
  assert.strictEqual(boardIssueText(items[1]), '未体检：宿主内置包，不在巡检范围')
  assert.strictEqual(boardIssueText({ score: null, issues: [] }), '未体检')
  assert.strictEqual(boardIssueText(items[0]), '正常健康')
  assert.strictEqual(boardIssueText(items[3]), '目录未解析')

  assert.deepStrictEqual(
    summarizeIssues(['生产代码出现同步 I/O (readFileSync)', 'A', '生产代码出现同步 I/O (readFileSync)', '生产代码出现同步 I/O (readFileSync)', 'A']),
    ['生产代码出现同步 I/O (readFileSync) (×3)', 'A (×2)'],
    '重复问题文案应保序聚合计数，不再刷屏',
  )
})

test('巡检看板：名称不截断，前 26 字符相同的两个插件分得清', () => {
  const workspace = tmpPluginDir('fleet-board-names')
  for (const name of ['dsh-client-ui-task-board-alpha', 'dsh-client-ui-task-board-beta']) {
    const dir = path.join(workspace, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', dsh: {} }))
    fs.writeFileSync(path.join(dir, 'index.js'), 'export default {}')
  }
  const res = spawnSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), workspace], { encoding: 'utf8', env: { ...process.env, DSH_PFA_NO_CACHE: '1' } })
  assert.strictEqual(res.status, 0, res.stderr)
  assert.ok(res.stdout.includes('dsh-client-ui-task-board-alpha'), `看板应给出完整名称：\n${res.stdout}`)
  assert.ok(res.stdout.includes('dsh-client-ui-task-board-beta'), `旧实现切到 26 字符，两行都显示 dsh-client-ui-task-board：\n${res.stdout}`)
})

test('巡检 worker 池：单线程连跑超过 10 个任务不再堆 error 监听器', () => {
  const workspace = tmpPluginDir('fleet-pool-many')
  // 4 条车道分 45 个任务，每条 12 个：旧实现每个任务挂一次 once('error') 且成功不摘，第 11 个起报 MaxListeners
  for (let i = 0; i < 45; i++) {
    const dir = path.join(workspace, `p${i}`)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `dsh-pool-demo-${i}`, version: '1.0.0', main: 'index.js', dsh: {} }))
    fs.writeFileSync(path.join(dir, 'index.js'), 'export default {}')
  }
  const res = spawnSync(process.execPath, [path.join(SCRIPTS, 'fleet-sweep.mjs'), workspace, '--json'], { encoding: 'utf8', env: { ...process.env, DSH_PFA_NO_CACHE: '1' } })
  assert.strictEqual(res.status, 0, res.stderr)
  assert.ok(!res.stderr.includes('MaxListenersExceededWarning'), `冷缓存巡检的标准错误里不该有监听器泄漏告警：\n${res.stderr}`)
  assert.strictEqual(JSON.parse(res.stdout).total, 45, '45 个插件都要巡检到')
})

test('巡检 worker 池：线程中途死掉时在途任务立即结算、不挂起，结果交回同步路径', async () => {
  const fakeWorker = path.join(tmpDir('fast-adapt-dead-worker-'), 'dead-worker.mjs')
  fs.writeFileSync(fakeWorker, "import { parentPort } from 'node:worker_threads'\nparentPort.on('message', () => process.exit(3))\n")
  const dir = tmpPluginDir('fleet-pool-dead')
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-pool-dead-demo', version: '1.0.0', main: 'index.js' }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply() {}')
  const plan = new Map([['a', { dir }], ['b', { dir }], ['c', { dir }]])
  const result = await Promise.race([
    prefetchFleetAudits(plan, { concurrency: 1, workerFile: fakeWorker }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('线程死后巡检挂起：在途任务等不到回包')), 15000)),
  ])
  assert.strictEqual(result.size, 0, '死线程没有回包，预取结果为空，三个任务都交回同步路径')
})

/** 模拟宿主：安装位只有 @deepseek-ai/dsh 一个包。 */
function mockHostScope(name) {
  const hostLocation = tmpPluginDir(name)
  fs.mkdirSync(path.join(hostLocation, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  fs.writeFileSync(path.join(hostLocation, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0-rc.4' }))
  return { location: hostLocation, version: '0.3.0-rc.4' }
}

test('审计：宿主包面缺包时先查插件侧能否解析——能解析降 INFO，解析不到才 HIGH', () => {
  const hostInfo = mockHostScope('host-absent-host')
  const importer = "import { hook } from '@deepseek-ai/dsh-hook-protocol'\nexport function apply() { return hook }\n"
  // 形态一（实机 web 端）：副本装在同 profile 的 node_modules 里，从插件目录逐级向上能解析到
  const profile = tmpPluginDir('host-absent-profile')
  const withPeerCopy = path.join(profile, 'node_modules', '@deepseek-ai', 'dsh-hooks-demo')
  fs.mkdirSync(withPeerCopy, { recursive: true })
  fs.writeFileSync(path.join(withPeerCopy, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hooks-demo', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(withPeerCopy, 'index.js'), importer)
  const copyDir = path.join(profile, 'node_modules', '@deepseek-ai', 'dsh-hook-protocol')
  fs.mkdirSync(copyDir, { recursive: true })
  fs.writeFileSync(path.join(copyDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hook-protocol', version: '0.3.0-rc.4' }))
  const a = auditPlugin(withPeerCopy, { hostInfo, hostLibText: null })
  assert.ok(!a.findings.some((f) => f.severity === 'HIGH' && f.title.includes('dsh-hook-protocol')), `可解析的包不该判 HIGH：${JSON.stringify(a.findings.map((f) => f.title))}`)
  const info = a.findings.find((f) => f.severity === 'INFO' && f.title.includes('非宿主包面'))
  assert.ok(info, '应有一条 INFO 如实披露它不在宿主包面、靠插件侧副本解析')
  assert.ok(info.detail.includes('装载不会因此失败') && info.detail.includes('dsh-hook-protocol'), info.detail)

  // 形态二（实机桌面端）：哪里都解析不到，保持 HIGH。单独一个 profile，上一形态的副本不能被它沿目录向上捡到
  const bareProfile = tmpPluginDir('host-absent-bare-profile')
  const withoutCopy = path.join(bareProfile, 'node_modules', '@deepseek-ai', 'dsh-hooks-bare')
  fs.mkdirSync(withoutCopy, { recursive: true })
  fs.writeFileSync(path.join(withoutCopy, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-hooks-bare', version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(withoutCopy, 'index.js'), importer)
  const b = auditPlugin(withoutCopy, { hostInfo, hostLibText: null })
  assert.ok(b.findings.some((f) => f.severity === 'HIGH' && f.title.includes('引用了本地宿主不存在的套件包 (@deepseek-ai/dsh-hook-protocol)'))
    , `解析不到必须照报 HIGH：${JSON.stringify(b.findings.map((f) => f.title))}`)
})

test('审计：按文件名被 child_process 调用方引用、且没有被 import 的脚本是独立进程垫片', () => {
  const dir = tmpPluginDir('spawned-shim')
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'spawned-shim-demo', version: '1.0.0', main: 'dist/index.js', dsh: {} }))
  const shim = "import { spawn } from 'node:child_process'\nfor (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {})\n"
  fs.writeFileSync(path.join(dir, 'dist', 'mcp-sanitize.mjs'), shim)
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), [
    "import { spawn } from 'node:child_process'",
    "const SHIM = 'mcp-sanitize.mjs'",
    "export const name = 'spawned-shim-demo'",
    'export const inject = []',
    'export function apply() { spawn(process.execPath, [SHIM]) }',
    '',
  ].join('\n'))
  const shimFindings = (report) => report.findings.filter((f) => f.file === 'dist/mcp-sanitize.mjs').map((f) => f.title)
  const spawned = auditPlugin(dir, { hostInfo: null, hostLibText: null })
  assert.deepStrictEqual(shimFindings(spawned), [], `子进程垫片里的信号处理不是热重载泄漏：${JSON.stringify(shimFindings(spawned))}`)

  // 同一个文件若也被宿主侧模块 import，它同时跑在宿主进程里，规则照常成立
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), `${fs.readFileSync(path.join(dir, 'dist', 'index.js'), 'utf8')}import './mcp-sanitize.mjs'\n`)
  const imported = auditPlugin(dir, { hostInfo: null, hostLibText: null })
  assert.ok(shimFindings(imported).some((t) => t.includes('未闭环注销')), `被 import 的同类文件照报：${JSON.stringify(shimFindings(imported))}`)
})
