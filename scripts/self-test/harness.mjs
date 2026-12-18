// 自检共用骨架：用例登记、临时目录、运行与汇总。
//
// 章节按节拆到本目录下的 *.test.mjs，scripts/self-test.mjs 只负责 import 各节
// 并执行——单文件有 2200 行体积门禁，拆节是门禁触线时的规定动作，别让单文件
// 无界生长。新增用例一律写进对应小节文件，不要塞回 self-test.mjs。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const tests = []

export function test(name, fn) {
  tests.push({ name, fn })
}

// 临时目录一律登记，结束统一清；用例里不要再写 try/finally + rmSync。
// 登记是默认动作而不是可选项：早先只有脚手架用例手工登记，其余 200 多个目录
// 靠用例自己记得删，漏一个就在 os.tmpdir 里留一个，跑一次自检泄漏 169 个。
export const tmpDirs = []

export function trackTmpDir(dir) {
  tmpDirs.push(dir)
  return dir
}

// prefix 传完整前缀（含结尾连字符），目录名与改造前逐字一致。
export function tmpDir(prefix) {
  return trackTmpDir(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

export function tmpPluginDir(name) {
  return tmpDir(`fast-adapt-${name}-`)
}

// 一次写一棵树：父目录自动补齐，用例只描述「相对路径 → 内容」。
export function writeTree(files, name = 'tree') {
  const dir = tmpPluginDir(name)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content)
  }
  return dir
}

const FINAL_GUARD_RE = /整套自检没有往用户真实台账写入/
const SHARD_MARKER = '__SHARD_SUMMARY__'

function cleanupTmpDirs() {
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }) } catch {}
  }
}

// 分片进程被杀死时也要清干净，否则残留目录没人回收。
process.on('exit', cleanupTmpDirs)

async function runSlice(slice, { emitMarker = false } = {}) {
  let passed = 0
  let skipped = 0
  const failures = []
  const slowMs = Number(process.env.DSH_PFA_SLOW_MS || 0)
  for (const { name, fn } of slice) {
    const t0 = slowMs > 0 ? performance.now() : 0
    try {
      const r = await fn()
      if (r && typeof r.skipped === 'string') {
        skipped++
        process.stderr.write(`  skip ${name}（${r.skipped}）\n`)
        continue
      }
      passed++
      const dt = slowMs > 0 ? performance.now() - t0 : 0
      process.stderr.write(`  ok  ${name}${slowMs > 0 && dt >= slowMs ? ` [${dt.toFixed(0)}ms]` : ''}\n`)
    } catch (err) {
      failures.push({ name, err })
      process.stderr.write(`FAIL  ${name}\n      ${err.message}\n`)
    }
  }
  if (emitMarker) {
    process.stdout.write(`${SHARD_MARKER}${JSON.stringify({ passed, skipped, failures: failures.map((f) => ({ name: f.name, message: f.err?.message || String(f.err) })) })}\n`)
  }
  return { passed, skipped, failures }
}

function runShardWorker(entryScript, shardIndex, totalShards) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [entryScript, `--shard=${shardIndex}/${totalShards}`], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '', err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('close', (code) => {
      const markerLine = out.split('\n').reverse().find((l) => l.startsWith(SHARD_MARKER))
      let summary = null
      if (markerLine) {
        try { summary = JSON.parse(markerLine.slice(SHARD_MARKER.length)) } catch {}
      }
      resolve({ shardIndex, code, err, summary })
    })
  })
}

export async function runTests() {
  cleanupTmpDirs()
  const shardArg = process.argv.find((a) => a.startsWith('--shard='))
  if (shardArg) {
    const [idxStr, totalStr] = shardArg.slice('--shard='.length).split('/')
    const idx = Number(idxStr), total = Number(totalStr)
    const slice = tests.filter((t, i) => !FINAL_GUARD_RE.test(t.name) && i % total === idx)
    const res = await runSlice(slice, { emitMarker: true })
    cleanupTmpDirs()
    if (res.failures.length) process.exit(1)
    return
  }

  const serial = process.argv.includes('--serial') || process.env.DSH_PFA_TEST_SERIAL === '1'
  const workerCount = serial ? 1 : Math.min(6, Math.max(2, os.cpus().length))
  if (workerCount <= 1 || tests.length < 16) {
    const { passed, skipped, failures } = await runSlice(tests)
    cleanupTmpDirs()
    process.stderr.write(`\n${passed} 项通过，${skipped} 项跳过，${failures.length} 项失败\n`)
    if (failures.length) process.exit(1)
    process.stderr.write('[PASS] plugin-fast-adapt 自检全部通过\n')
    return
  }

  // 主控进程按分片并发拉起独立工作进程（隔离 process.env/缓存根，并行跑完所有子进程用例）
  const entryScript = process.argv[1]
  const shardResults = await Promise.all(
    Array.from({ length: workerCount }, (_, i) => runShardWorker(entryScript, i, workerCount))
  )

  let passed = 0, skipped = 0
  const failures = []
  for (const r of shardResults) {
    // 仅保留用例结果行，过滤各分片重复的节标题噪音
    for (const line of r.err.split('\n')) {
      if (/^\s*(ok  |skip |FAIL  |\s{6})/.test(line)) process.stderr.write(`${line}\n`)
    }
    if (r.summary) {
      passed += r.summary.passed
      skipped += r.summary.skipped
      for (const f of r.summary.failures || []) failures.push({ name: f.name, err: new Error(f.message) })
    } else if (r.code !== 0) {
      failures.push({ name: `shard-${r.shardIndex}`, err: new Error(`分片异常退出 (${r.code}): ${r.err.slice(-300)}`) })
    }
  }

  // 真实台账守卫放在所有并发分片结束后由主控进程执行，确保覆盖整套自检
  const finalGuards = tests.filter((t) => FINAL_GUARD_RE.test(t.name))
  const guardRes = await runSlice(finalGuards)
  passed += guardRes.passed
  skipped += guardRes.skipped
  failures.push(...guardRes.failures)

  cleanupTmpDirs()
  process.stderr.write(`\n${passed} 项通过，${skipped} 项跳过，${failures.length} 项失败（${workerCount} 路并行）\n`)
  if (failures.length) process.exit(1)
  process.stderr.write('[PASS] plugin-fast-adapt 自检全部通过\n')
}
