#!/usr/bin/env node
// release-check.mjs —— 发布前只读预检：版本一致、pack 内容、tag、npm、自检与工作区。
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gitChildEnv } from './lib/proc-env.mjs'
import { printJson } from './lib/scanner.mjs'
import { readPackageJson } from './lib/package-json.mjs'
import { CHECK_VERDICT } from './lib/run-states.mjs'
import { PKG_NAME, checkVersionSync, checkPackFiles, checkTag, checkNpm, checkWorktree, summarize, tail } from './lib/release-rules.mjs'

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SPAWN_SHELL = process.platform === 'win32'

function run(cmd, args, timeout = 60_000) {
  try {
    const opts = { cwd: TOOL_DIR, encoding: 'utf8', shell: SPAWN_SHELL, timeout, stdio: 'pipe' }
    return { ok: true, stdout: execFileSync(cmd, args, cmd === 'git' ? { ...opts, env: gitChildEnv().env } : opts), stderr: '' }
  } catch (err) { return { ok: false, stdout: String(err.stdout || ''), stderr: String(err.stderr || err.message || '') } }
}

const argv = process.argv.slice(2)
const USAGE = '用法: node scripts/release-check.mjs [--offline] [--skip-test]'
if (argv.includes('--help') || argv.includes('-h')) { process.stderr.write(`${USAGE}\n`); process.exit(0) }
const unknown = argv.find((a) => a.startsWith('--') && !['--offline', '--skip-test'].includes(a))
if (unknown) { process.stderr.write(`未知参数「${unknown}」\n${USAGE}\n`); process.exit(2) }
const offline = argv.includes('--offline'), skipTest = argv.includes('--skip-test')

const packageVersion = readPackageJson(TOOL_DIR)?.version ?? null
let manifestVersion = null
try { manifestVersion = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, '.claude-plugin/plugin.json'), 'utf8')).version ?? null } catch {}
const checks = [checkVersionSync(packageVersion, manifestVersion)]

const packRes = run('npm', ['pack', '--dry-run', '--json'])
if (!packRes.ok) checks.push({ id: 'pack', status: CHECK_VERDICT.FAIL, detail: `npm pack 失败：${tail(packRes.stderr || packRes.stdout)}` })
else {
  try {
    const p = JSON.parse(packRes.stdout), entry = Array.isArray(p) ? p[0] : p
    checks.push(checkPackFiles((entry?.files ?? []).map((f) => f.path)))
  } catch (err) { checks.push({ id: 'pack', status: CHECK_VERDICT.FAIL, detail: `npm pack JSON 解析失败：${err.message}` }) }
}

const lTags = (() => { const r = run('git', ['tag', '-l'], 20_000); return r.ok ? r.stdout.split('\n').map((s) => s.trim()).filter(Boolean) : [] })()
const rTags = offline ? null : (() => {
  const r = run('git', ['ls-remote', '--tags', 'origin'], 20_000)
  return r.ok ? r.stdout.split('\n').map((l) => (l.split('\t')[1] ?? '').replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')).filter(Boolean) : null
})()
checks.push(checkTag({ version: packageVersion, localTags: lTags, remoteTags: rTags, offline }))

if (offline) checks.push(checkNpm({ version: packageVersion, offline: true }))
else {
  const exact = run('npm', ['view', `${PKG_NAME}@${packageVersion}`, 'version'], 30_000)
  if (!exact.ok) {
    const err = exact.stderr || exact.stdout || ''
    checks.push(checkNpm({ version: packageVersion, error: /E404|not found|No match found/i.test(err) ? null : err }))
  } else {
    const lat = run('npm', ['view', PKG_NAME, 'dist-tags.latest'], 30_000)
    checks.push(checkNpm({ version: packageVersion, published: exact.stdout.trim() || null, latest: lat.ok ? lat.stdout.trim() || null : null }))
  }
}

if (skipTest) checks.push({ id: 'test', status: CHECK_VERDICT.SKIP, detail: '--skip-test' })
else {
  const t = run('npm', ['test'], 180_000)
  checks.push(t.ok ? { id: 'test', status: CHECK_VERDICT.PASS, detail: tail(t.stderr, 80).split('\n').pop() || '通过' } : { id: 'test', status: CHECK_VERDICT.FAIL, detail: `自检失败：${tail(t.stderr || t.stdout, 240)}` })
}

const clean = run('git', ['status', '--porcelain'], 20_000)
checks.push(checkWorktree(clean.ok ? clean.stdout : ''))

const summary = summarize(checks)
printJson({ version: packageVersion, checks, summary, offline, skipTest })
process.stderr.write(`\n发布预检 ${PKG_NAME}@${packageVersion} → ${summary.verdict}\n`)
process.exit(summary.fail > 0 ? 1 : summary.unknown > 0 ? 2 : 0)
