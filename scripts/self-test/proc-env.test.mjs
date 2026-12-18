// proc-env.test.mjs —— 子进程环境净化与链接安全删除的自检用例。
//
// 这组用例对应 2026-11-05 在 DSH 宿主会话内的实录：宿主做子进程凭证擦除时摘掉
// GIT_CONFIG_KEY_n 却留下 GIT_CONFIG_COUNT/VALUE_n，git 读到残缺组直接
// 「fatal: unable to parse command-line config」，本工具里每条 git 调用全挂。
// 用例覆盖三种形态：健康组不动、残缺组摘净、执行面真的能跑通 git。
// 零外部依赖；git 不可用的机器上只跳过「真跑 git」那一条，其余照跑。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, tmpPluginDir } from './harness.mjs'
import { cleanGitEnv, diagnoseGitConfigGroup, gitChildEnv, removeDirSafely } from '../lib/proc-env.mjs'

const BROKEN = {
  PATH: process.env.PATH,
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_VALUE_1: 'false',
}

test('proc-env：健康配置组判为不残缺，环境对象一个字节不改', () => {
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.bare', GIT_CONFIG_VALUE_0: 'false' }
  assert.deepStrictEqual(diagnoseGitConfigGroup(env), { broken: false, count: 1, missingKeys: [] })
  const result = gitChildEnv(env)
  assert.strictEqual(result.repaired, false)
  assert.strictEqual(result.env, env, '组健康时必须返回同一个对象，不做无谓复制')
})

test('proc-env：无 GIT_CONFIG_COUNT 时不介入', () => {
  const env = { PATH: process.env.PATH }
  assert.strictEqual(gitChildEnv(env).repaired, false)
  assert.strictEqual(gitChildEnv(env).env, env)
})

test('proc-env：残缺组报出缺哪些键，净化后整组摘净且计数落 0', () => {
  const diagnosis = diagnoseGitConfigGroup(BROKEN)
  assert.strictEqual(diagnosis.broken, true)
  assert.deepStrictEqual(diagnosis.missingKeys, ['GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1'])

  const { env, repaired } = gitChildEnv(BROKEN)
  assert.strictEqual(repaired, true)
  assert.notStrictEqual(env, BROKEN, '净化要出副本，不动调用方的对象')
  assert.strictEqual(env.GIT_CONFIG_COUNT, '0', '显式表达零组命令行配置')
  assert.strictEqual(env.GIT_CONFIG_KEY_0, undefined)
  assert.strictEqual(env.GIT_CONFIG_VALUE_0, undefined)
  assert.strictEqual(env.GIT_CONFIG_VALUE_1, undefined)
  assert.strictEqual(BROKEN.GIT_CONFIG_COUNT, '2', '调用方对象保持原样')
})

test('proc-env：不碰 GIT_CONFIG_GLOBAL / SYSTEM / NOSYSTEM 这三个单键', () => {
  const env = {
    ...BROKEN,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const { env: cleaned } = gitChildEnv(env)
  assert.strictEqual(cleaned.GIT_CONFIG_GLOBAL, '/dev/null')
  assert.strictEqual(cleaned.GIT_CONFIG_SYSTEM, '/dev/null')
  assert.strictEqual(cleaned.GIT_CONFIG_NOSYSTEM, '1')
})

test('proc-env：计数本身不是合法数字也按残缺处理', () => {
  assert.strictEqual(diagnoseGitConfigGroup({ GIT_CONFIG_COUNT: 'abc' }).broken, true)
  assert.strictEqual(diagnoseGitConfigGroup({ GIT_CONFIG_COUNT: '-1' }).broken, true)
  assert.strictEqual(diagnoseGitConfigGroup({ GIT_CONFIG_COUNT: '0' }).broken, false, '零组是合法的')
})

test('proc-env：cleanGitEnv 可直接拼进自造 env', () => {
  const cleaned = cleanGitEnv({ ...BROKEN, DSH_PFA_RUNS_DIR: '/tmp/runs' })
  assert.strictEqual(cleaned.GIT_CONFIG_COUNT, '0')
  assert.strictEqual(cleaned.DSH_PFA_RUNS_DIR, '/tmp/runs')
})

test('proc-env：残缺组下 git 子进程真的能跑通（实录形态回归）', () => {
  let gitAvailable = true
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', env: cleanGitEnv(process.env) })
  } catch {
    gitAvailable = false
  }
  if (!gitAvailable) {
    process.stderr.write('  （跳过：本机 git 不可用）\n')
    return
  }

  const dir = tmpPluginDir('git-env')
  // 关键点：显式把「残缺组」交给 git，净化必须让这条命令活下来。
  // 不净化时 git 在这里就 fatal（实录：error: missing config key GIT_CONFIG_KEY_0）。
  const env = cleanGitEnv({ ...process.env, ...BROKEN })
  execFileSync('git', ['init', '-q'], { cwd: dir, env })
  fs.writeFileSync(`${dir}/a.txt`, 'x')
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-A'], { cwd: dir, env })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x'], { cwd: dir, env })
  assert.strictEqual(execFileSync('git', ['status', '--porcelain'], { cwd: dir, env, encoding: 'utf8' }).trim(), '', '提交后工作树应干净')

})

test('proc-env：removeDirSafely 对真实目录递归删、对文件与链接只删本身', () => {
  const base = tmpPluginDir('proc-env-rm')
  const realDir = path.join(base, 'real')
  fs.mkdirSync(path.join(realDir, 'inner'), { recursive: true })
  fs.writeFileSync(path.join(realDir, 'inner', 'x.txt'), 'x')
  assert.deepStrictEqual(removeDirSafely(realDir), { removed: true, kind: 'dir' })
  assert.strictEqual(fs.existsSync(realDir), false)

  const file = path.join(base, 'a.txt')
  fs.writeFileSync(file, 'a')
  assert.deepStrictEqual(removeDirSafely(file), { removed: true, kind: 'file' })

  // 不存在的路径不报错、不伪造删除
  assert.deepStrictEqual(removeDirSafely(path.join(base, 'nope')), { removed: false, kind: 'absent' })

})

test('proc-env：removeDirSafely 删链接时绝不跟随进入目标（常设规则锚点）', () => {
  if (process.platform === 'win32') {
    process.stderr.write('  （跳过：Windows 建符号链接需特权，形态与 POSIX 不同）\n')
    return
  }
  const base = tmpPluginDir('proc-env-link')
  const target = path.join(base, 'target')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep')
  const link = path.join(base, 'link')
  fs.symlinkSync(target, link, 'dir')

  const result = removeDirSafely(link)
  assert.strictEqual(result.kind, 'symlink', '链接要按链接处理，不按目录递归删')
  assert.strictEqual(result.removed, true)
  assert.strictEqual(fs.existsSync(link), false, '链接本身应被删掉')
  assert.strictEqual(fs.existsSync(path.join(target, 'keep.txt')), true, '链接目标的内容一个字节都不能少')

})

test('适配：技能引用的上游权威来源都在稀疏面里（防文档里的出处变成死链）', async () => {
  const { SPARSE_DOC_PATHS, verifyAuthoritySource } = await import('../guide-sync.mjs')
  // 这三个目录是 SKILL.md 表格里点名的权威来源，缺一个就有引用点不开
  for (const required of ['docs/upgrade-guide', 'docs/defensive-patterns', 'docs/persistence-changes']) {
    assert.ok(SPARSE_DOC_PATHS.includes(required), `稀疏面必须包含 ${required}，否则缓存快照里不存在，文档出处变死链`)
  }
  // 绝对路径与缺参两种边界：不抛错、不误报「在」
  assert.strictEqual(verifyAuthoritySource(null, 'docs/upgrade-guide').present, false)
  assert.strictEqual(verifyAuthoritySource('/nonexistent-root-xyz', 'docs/upgrade-guide').present, false)
  const dir = tmpPluginDir('authority-source')
  fs.mkdirSync(path.join(dir, 'docs', 'upgrade-guide'), { recursive: true })
  assert.strictEqual(verifyAuthoritySource(dir, 'docs/upgrade-guide').present, true)
  assert.strictEqual(verifyAuthoritySource(dir, 'docs/defensive-patterns').present, false)

})

// ---- 2026-12-19：链接 worktree 的钩子环境把仓库定向变量带进子进程，自检的临时仓库用例改写了调用方仓库 ----

test('proc-env：钩子注入的仓库定向变量被剥离，其余 GIT_* 单键不动', () => {
  const hookEnv = {
    PATH: process.env.PATH,
    GIT_DIR: '/repo/.git/worktrees/wt',
    GIT_INDEX_FILE: '/repo/.git/worktrees/wt/index',
    GIT_WORK_TREE: '/repo-wt',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_AUTHOR_DATE: '@1 +0800',
    GIT_COMMITTER_EMAIL: 'c@c',
    GIT_EDITOR: ':',
    GIT_EXEC_PATH: '/opt/git/libexec',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const result = gitChildEnv(hookEnv)
  for (const k of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_EMAIL']) {
    assert.strictEqual(result.env[k], undefined, `${k} 必须被剥离`)
  }
  assert.ok(result.stripped.includes('GIT_DIR') && result.stripped.includes('GIT_INDEX_FILE'), '剥离清单要如实报出')
  assert.strictEqual(result.env.GIT_EDITOR, ':')
  assert.strictEqual(result.env.GIT_EXEC_PATH, '/opt/git/libexec')
  assert.strictEqual(result.env.GIT_CONFIG_NOSYSTEM, '1')
  assert.strictEqual(result.repaired, false, 'repaired 只表示配置组修复，不混进剥离')
  assert.strictEqual(hookEnv.GIT_DIR, '/repo/.git/worktrees/wt', '调用方对象保持原样')
  const plain = { PATH: process.env.PATH }
  assert.strictEqual(gitChildEnv(plain).env, plain, '干净环境返回同一个对象（既有契约）')
})

test('proc-env：链接 worktree 的 pre-commit 环境不再带偏临时仓库（事故形态端到端回归）', () => {
  let gitOk = true
  try { execFileSync('git', ['--version'], { stdio: 'ignore' }) } catch { gitOk = false }
  if (!gitOk) return { skipped: '本机 git 不可用' }
  const base = { ...process.env }
  for (const k of Object.keys(base)) if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|PREFIX|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|AUTHOR_|COMMITTER_)/.test(k)) delete base[k]
  const rootDir = tmpPluginDir('hookenv-cases')
  const g = (cwd, args, env = base) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env, encoding: 'utf8' })
  const procEnvUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', 'lib', 'proc-env.mjs')).href

  const runCase = (name, { clean }) => {
    const repo = path.join(rootDir, `repo-${name}`)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, ['init', '-q'])
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n')
    g(repo, ['add', '-A'])
    g(repo, ['commit', '-qm', 'base'])
    const wt = `${repo}-wt`
    g(repo, ['worktree', 'add', '-q', wt, '-b', `probe-${name}`])
    const work = path.join(rootDir, `work-${name}`)
    const bare = path.join(rootDir, `bare-${name}`)
    const scratch = path.join(rootDir, `scratch-${name}`)
    for (const d of [work, scratch]) fs.mkdirSync(d, { recursive: true })
    // 与 fleet.test.mjs 的 pr-gate 用例同形：init --bare、配测试身份、commit、push -u origin
    const probe = path.join(rootDir, `probe-${name}.mjs`)
    fs.writeFileSync(probe, [
      `import { cleanGitEnv } from ${JSON.stringify(procEnvUrl)}`,
      "import { execFileSync } from 'node:child_process'",
      "import fs from 'node:fs'",
      'if (!process.env.PFA_PROBE_NO_CLEAN) process.env = cleanGitEnv(process.env)',
      "const run = (args, cwd) => { try { execFileSync('git', args, { cwd, env: process.env, stdio: 'ignore' }) } catch {} }",
      'const { PFA_BARE: bare, PFA_WORK: work, PFA_SCRATCH: scratch } = process.env',
      "run(['init', '--bare', bare], scratch)",
      "run(['init', '-q'], work)",
      "fs.writeFileSync(work + '/x.txt', 'x')",
      "run(['config', 'user.email', 'test@example.com'], work)",
      "run(['config', 'user.name', 'Test'], work)",
      "run(['add', '-A'], work)",
      "run(['remote', 'add', 'origin', bare], work)",
      "run(['commit', '--no-verify', '-qm', 'init'], work)",
      "run(['push', '-u', 'origin', 'HEAD'], work)",
      '',
    ].join('\n'))
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    fs.writeFileSync(hook, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(probe)}\n`)
    fs.chmodSync(hook, 0o755)
    fs.writeFileSync(path.join(wt, 'b.txt'), 'b\n')
    g(wt, ['add', '-A'])
    let threw = false
    try {
      g(wt, ['commit', '-qm', 'probe-change'], { ...base, PFA_WORK: work, PFA_BARE: bare, PFA_SCRATCH: scratch, ...(clean ? {} : { PFA_PROBE_NO_CLEAN: '1' }) })
    } catch { threw = true }
    let localConfig = ''
    try { localConfig = g(repo, ['config', '--local', '--list']) } catch {}
    let branchLog = null
    try { branchLog = g(repo, ['log', '--format=%s', `probe-${name}`]).trim().split('\n') } catch {}
    let workLog = null
    try { workLog = execFileSync('git', ['-C', work, 'log', '-1', '--format=%s'], { encoding: 'utf8', env: base }).trim() } catch {}
    return { threw, localConfig, branchLog, workLog }
  }

  const cleaned = runCase('clean', { clean: true })
  assert.deepStrictEqual(cleaned.branchLog, ['probe-change', 'base'], '钩子里临时仓库的 git commit 不能写进调用方分支')
  assert.ok(!/^user\./m.test(cleaned.localConfig), `临时仓库的测试身份不能写进调用方 config：\n${cleaned.localConfig}`)
  assert.ok(!/^core\.bare=true/m.test(cleaned.localConfig), 'core.bare 不能被改成 true')
  assert.strictEqual(cleaned.workLog, 'init', '钩子里的临时仓库应照常完成自己的提交（用例不是空跑）')

  // 对照：不净化时同一钩子形态真的会改写调用方仓库——证明这条用例抓得住回归
  const raw = runCase('raw', { clean: false })
  const corrupted = raw.threw || /^user\.|^core\.bare=true/m.test(raw.localConfig) || JSON.stringify(raw.branchLog) !== '["probe-change","base"]'
  assert.ok(corrupted, `不净化应复现事故：threw=${raw.threw} config=${JSON.stringify(raw.localConfig)} branch=${JSON.stringify(raw.branchLog)}`)
})
