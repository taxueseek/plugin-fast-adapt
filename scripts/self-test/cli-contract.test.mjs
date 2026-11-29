// cli-contract.test.mjs —— 入口脚本的命令行契约门禁。
//
// 背景（2026-11-29 逐个入口实测，传 --zz-unknown-flag）：
//   fleet-sweep / plugin-audit / env-heal   静默吞掉，照常干活
//   code-scan / standards-scan / fix-peer-deps   报了，退出码 1
//   log-doctor / sync-skill / write-gate    直接抛堆栈
// 「未知参数要报错」此前靠每个入口自觉，10-27 给 run.mjs 加过一次，别处没有跟上。
// 这里改成门禁：scripts/ 下每个入口都必须做到——不吞、说明是哪个参数、不抛堆栈。
// 新加入口脚本自动纳入，不需要登记。
//
// 退出码不强拉齐：多数入口 2 = 用法错误；run.mjs / fleet-sweep / run-log 的 2 已被
// 「有结论」占用（见 SKILL.md 与各脚本头注），它们的用法错误保持 1。门禁只要求非 0。

import assert from 'node:assert'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from './harness.mjs'

const SCRIPTS = path.resolve(import.meta.dirname, '..')
// self-test 自己不接开关；被 import 时不执行主流程，不在此列
const ENTRIES = fs
  .readdirSync(SCRIPTS)
  .filter((f) => f.endsWith('.mjs') && f !== 'self-test.mjs')
  .sort()

function isolatedEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-adapt-cli-'))
  // 运行日志与缓存都指到临时目录：门禁只验「没开始干活」，不能往真实用户状态里写
  return {
    cwd: dir,
    env: { ...process.env, DSH_PFA_RUNS_DIR: dir, DSH_PFA_CACHE_DIR: dir, DSH_PFA_NO_LOG: '1' },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}

test(`CLI 契约：${ENTRIES.length} 个入口脚本对未知开关一律报错、不干活、不抛堆栈`, () => {
  const { cwd, env, cleanup } = isolatedEnv()
  try {
    for (const entry of ENTRIES) {
      const r = spawnSync(process.execPath, [path.join(SCRIPTS, entry), '--zz-unknown-flag'], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 60_000,
      })
      const out = `${r.stdout}\n${r.stderr}`
      assert.ok(r.error === undefined, `${entry} 没跑完: ${r.error?.message}`)
      assert.notStrictEqual(r.status, 0, `${entry} 把未知开关静默吞了（退出码 0）:\n${out.slice(0, 300)}`)
      assert.match(out, /未知参数/, `${entry} 没有说明是哪个参数错了:\n${out.slice(0, 300)}`)
      assert.doesNotMatch(r.stderr, /^\s+at .+:\d+:\d+\)?\s*$/m, `${entry} 用法错误不该抛堆栈:\n${r.stderr.slice(0, 300)}`)
    }
  } finally {
    cleanup()
  }
})

test('CLI 契约：退出码 2 已被结论占用的入口，用法错误用 1，不与结论撞码', () => {
  const { cwd, env, cleanup } = isolatedEnv()
  try {
    const run = (entry) =>
      spawnSync(process.execPath, [path.join(SCRIPTS, entry), '--zz-unknown-flag'], { cwd, env, encoding: 'utf8', timeout: 60_000 }).status
    assert.strictEqual(run('run.mjs'), 1, 'run.mjs：2 = 有 critical/high 命中，用法错误应为 1')
    assert.strictEqual(run('fleet-sweep.mjs'), 1, 'fleet-sweep：2 = 存在 broken，用法错误应为 1')
    assert.strictEqual(run('run-log.mjs'), 1, 'run-log：2 = sanitize 的 PR 守卫拦截，用法错误应为 1')
  } finally {
    cleanup()
  }
})

test('CLI 契约：会动文件的入口认得自己的合法开关（--help 不触发任何动作）', () => {
  const { cwd, env, cleanup } = isolatedEnv()
  try {
    for (const entry of ['env-heal.mjs', 'fleet-sweep.mjs', 'plugin-audit.mjs', 'quick-smoke.mjs', 'code-scan.mjs', 'run-log.mjs']) {
      const r = spawnSync(process.execPath, [path.join(SCRIPTS, entry), '--help'], { cwd, env, encoding: 'utf8', timeout: 60_000 })
      assert.strictEqual(r.status, 0, `${entry} --help 应退出 0:\n${r.stderr.slice(0, 200)}`)
      assert.match(`${r.stdout}${r.stderr}`, /用法/, `${entry} --help 应打印用法`)
      assert.doesNotMatch(r.stdout, /^\{/m, `${entry} --help 不该顺带干活输出 JSON`)
    }
  } finally {
    cleanup()
  }
})
