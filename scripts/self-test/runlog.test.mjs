// runlog.test.mjs —— 运行日志的记录种类与入口覆盖。
//
// 背景（2026-11-29 复盘，108 条真实台账）：
//   1. 只有 run.mjs 与宿主内工具写日志。单独跑 plugin-audit / env-doctor /
//      fleet-sweep 不留痕，近三轮发布的「实测」在台账里完全不可见。
//   2. 铺开日志后有个必须先堵的洞：所有记录进同一份 index.jsonl，而 run.mjs
//      的极速路径靠 getLatestSuccessfulRun 找「上次全量通过」。一条只做了体检、
//      没跑扫描的记录，其 scan 不是 error、criticalOrHigh 是 null（当 0 算），
//      在旧判据下会被当成可复用的健康结论。
//   所以记录带 kind 字段，出结论的入口都留痕，消费方只认自己要的那种。
//
// 本文件在 self-test.mjs 里排在最后一节：末尾的守卫要等前面所有用例跑完，
// 才核对用户真实台账没有被自检写入。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { test, tmpDir as mkTmpDir } from './harness.mjs'
import { writeRunLog, listRuns, getLatestSuccessfulRun, runKindOf, isFullRun, realLogRoots, RUN_KIND } from '../lib/runlog.mjs'
import { correlateRuns, describeRunKind } from '../run-log.mjs'

const SCRIPTS = path.resolve(import.meta.dirname, '..')

// ── 守卫的基线：在本节被 import 时（所有用例开跑之前）先数一遍 ──────────────
// 读不到与没有是两回事：台账存在但读不出来时，前后两次都数成 0，守卫会静默通过。
function countRealIndex() {
  const state = { total: 0, blocked: [] }
  for (const root of realLogRoots()) {
    const file = path.join(root, 'index.jsonl')
    try {
      state.total += fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length
    } catch (err) {
      if (err?.code !== 'ENOENT') state.blocked.push(`${file}（${err?.code || err?.message}）`)
    }
  }
  return state
}
const REAL_INDEX_BEFORE = countRealIndex()

function tmpDir(label) {
  return mkTmpDir(`fast-adapt-runlog-${label}-`)
}

/** 一个最小插件目录（package.json + 入口）。 */
function tinyPlugin(dir, name = 'tiny-plugin') {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', main: 'index.js', dsh: {} }))
  fs.writeFileSync(path.join(dir, 'index.js'), 'export function apply(ctx) {}\nexport default { apply }\n')
  return dir
}

function readIndex(runsDir) {
  return fs.readFileSync(path.join(runsDir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

function run(entry, args, env, cwd = process.cwd()) {
  return spawnSync(process.execPath, [path.join(SCRIPTS, entry), ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120_000 })
}

/** 读索引文件，按写入先后（与 listRuns 的「新的在前」相反）。 */

test('运行日志：旧记录没有 kind 字段时按来源推断（宿主内工具→audit，其余→run）', () => {
  assert.strictEqual(runKindOf({ plugin: 'a', phases: { scan: 'ok' } }), RUN_KIND.RUN)
  assert.strictEqual(runKindOf({ source: 'in-host-plugin', audit: {} }), RUN_KIND.AUDIT)
  assert.strictEqual(runKindOf({ kind: RUN_KIND.FLEET }), RUN_KIND.FLEET)
  assert.strictEqual(runKindOf(null), RUN_KIND.RUN, '空记录按 run 处理，与旧索引条目一致')
  assert.ok(isFullRun({ phases: { scan: 'ok' } }), '无 kind 的旧记录仍是全量运行')
  assert.ok(!isFullRun({ kind: RUN_KIND.AUDIT }), '体检记录不是全量运行')
})

test('运行日志：DSH_PFA_NO_LOG=1 时任何写入点都不落文件（开关在 writeRunLog 统一判）', () => {
  const runsDir = tmpDir('nolog')
  const prevNoLog = process.env.DSH_PFA_NO_LOG
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  process.env.DSH_PFA_NO_LOG = '1'
  try {
    assert.strictEqual(writeRunLog({ time: new Date().toISOString(), plugin: { name: 'p' }, tool: {} }), null)
    assert.ok(!fs.existsSync(runsDir) || fs.readdirSync(runsDir).length === 0, '关闭日志后不应产生任何文件')
  } finally {
    delete process.env.DSH_PFA_NO_LOG
    if (prevNoLog !== undefined) process.env.DSH_PFA_NO_LOG = prevNoLog
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('运行日志：极速路径只认全量运行，只做过体检的记录不会被当成「上次通过」', () => {
  const runsDir = tmpDir('fastpass')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const clean = { findings: 0, criticalOrHigh: 0, auditScore: 100, smoke: true, phases: { scan: 'ok', smoke: 'ok', typecheck: 'skipped', realSmoke: null } }
    writeRunLog({ ...clean, time: '2026-11-20T00:00:00.000Z', plugin: { name: 'p-fast', version: '1.0.0' }, tool: {} }, { toolDir: null })
    // 更新的一条体检记录：扫描没跑、命中数缺失。旧判据下它满足全部「成功」条件。
    writeRunLog(
      { kind: RUN_KIND.AUDIT, time: '2026-11-28T00:00:00.000Z', plugin: { name: 'p-fast', version: '1.0.0' }, audit: { overallScore: 60 }, tool: {} },
      { toolDir: null },
    )
    writeRunLog({ kind: RUN_KIND.AUDIT, time: '2026-11-28T00:00:00.000Z', plugin: { name: 'p-audit-only', version: '1.0.0' }, audit: { overallScore: 60 }, tool: {} }, { toolDir: null })

    assert.strictEqual(getLatestSuccessfulRun('p-fast')?.time, '2026-11-20T00:00:00.000Z', '更新的体检记录不应顶掉真正的全量运行')
    assert.strictEqual(getLatestSuccessfulRun('p-audit-only'), null, '只有体检记录的插件没有可复用的健康结论')
    // 不带过滤时体检记录仍在索引里——它没有被丢掉，只是不参与复用
    assert.deepStrictEqual(listRuns(10).map((r) => r.kind), [RUN_KIND.AUDIT, RUN_KIND.AUDIT, RUN_KIND.RUN])
    assert.deepStrictEqual(listRuns(10, { kinds: [RUN_KIND.RUN] }).map((r) => r.plugin), ['p-fast'])
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('运行日志：交叉核对只看全量运行，较新的体检记录不顶掉它', () => {
  const runsDir = tmpDir('corr')
  const logsDir = tmpDir('corr-logs')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const clean = { findings: 0, criticalOrHigh: 0, auditScore: 91, smoke: true, phases: { scan: 'ok', smoke: 'ok', typecheck: 'skipped', realSmoke: null } }
    writeRunLog({ ...clean, time: '2026-11-20T00:00:00.000Z', plugin: { name: 'p-corr', version: '1.0.0' }, tool: {} }, { toolDir: null })
    writeRunLog({ kind: RUN_KIND.AUDIT, time: '2026-11-28T00:00:00.000Z', plugin: { name: 'p-corr', version: '1.0.0' }, audit: { overallScore: 40 }, tool: {} }, { toolDir: null })
    const report = correlateRuns({ logsDir, limit: 10 })
    assert.strictEqual(report.plugins.length, 1)
    assert.strictEqual(report.plugins[0].latestRun.auditScore, 91, '交叉核对读到的应是全量运行的结论')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('运行日志：带 scope 的包名也能落盘（旧实现拼出不存在的子目录后静默丢弃）', () => {
  const runsDir = tmpDir('scoped')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const logged = writeRunLog({ kind: RUN_KIND.AUDIT, time: new Date().toISOString(), plugin: { name: '@scope/panel-ui', version: '1.0.0' }, audit: { overallScore: 80 }, tool: {} }, { toolDir: null })
    assert.ok(logged, '@scope 包的日志应写入成功')
    assert.strictEqual(logged.file, path.join(runsDir, path.basename(logged.file)), '文件必须直接落在日志根下')
    assert.strictEqual(readIndex(runsDir)[0].plugin, '@scope/panel-ui', '索引里保留原始包名')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('运行日志：同一插件同一毫秒连写两条，明细文件不互相覆盖', () => {
  // 文件名 = 毫秒时间戳 + 插件名。重名时旧实现直接覆盖：索引追加成两行，
  // 两行却指向同一份明细，前一条记录的历史就这样静默丢了。
  const runsDir = tmpDir('collision')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const now = new Date('2026-11-29T00:00:00.000Z')
    const first = writeRunLog({ time: now.toISOString(), plugin: { name: 'p-same' }, audit: { overallScore: 90 }, tool: {} }, { toolDir: null, now })
    const second = writeRunLog({ kind: RUN_KIND.AUDIT, time: now.toISOString(), plugin: { name: 'p-same' }, audit: { overallScore: 40 }, tool: {} }, { toolDir: null, now })
    assert.notStrictEqual(first.file, second.file, '重名时应生成不同的文件名')
    assert.strictEqual(JSON.parse(fs.readFileSync(first.file, 'utf8')).audit.overallScore, 90, '第一条记录的明细不应被覆盖')
    assert.strictEqual(JSON.parse(fs.readFileSync(second.file, 'utf8')).audit.overallScore, 40)
    assert.strictEqual(new Set(readIndex(runsDir).map((r) => r.file)).size, 2, '索引两行应各指向自己的明细文件')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('运行日志：list 给非全量记录标种类并显示它自己的结论；全量运行不挂标签', () => {
  const run = describeRunKind({ kind: RUN_KIND.RUN, findings: 3, phases: { scan: 'ok' } })
  assert.deepStrictEqual([run.tag, run.showPhases], ['', true])
  const audit = describeRunKind({ kind: RUN_KIND.AUDIT, auditScore: 72, priorityCounts: { P0: 1, P1: 3 } })
  assert.deepStrictEqual([audit.tag, audit.detail, audit.showPhases], ['[体检]', '得分=72 P0=1 P1=3', false])
  const fleet = describeRunKind({ kind: RUN_KIND.FLEET, fleet: { total: 37, healthy: 30, warning: 5, broken: 2 } })
  assert.deepStrictEqual([fleet.tag, fleet.detail], ['[巡检]', '共 37 个：健康 30 / 需优化 5 / 高危 2'])
  const doctor = describeRunKind({ kind: RUN_KIND.DOCTOR, doctor: { ghostHost: 'stale', overlayFindings: 4, falseGreen: 0, activation: 'WARN' } })
  assert.deepStrictEqual([doctor.tag, doctor.detail], ['[环境]', '幽灵宿主=stale 覆盖层=4 假绿=0 就绪=WARN'])
})

test('运行日志：--latest 指最近一次全量运行，较新的体检记录不顶掉它', () => {
  const runsDir = tmpDir('latest')
  const env = { DSH_PFA_RUNS_DIR: runsDir }
  const clean = { findings: 0, criticalOrHigh: 0, auditScore: 100, smoke: true, phases: { scan: 'ok', smoke: 'ok', typecheck: 'skipped', realSmoke: null } }
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    writeRunLog({ ...clean, time: '2026-11-20T00:00:00.000Z', plugin: { name: 'p-latest', version: '1.0.0' }, tool: {} }, { toolDir: null })
    writeRunLog({ kind: RUN_KIND.AUDIT, time: '2026-11-28T00:00:00.000Z', plugin: { name: 'p-latest', version: '1.0.0' }, audit: { overallScore: 40 }, tool: {} }, { toolDir: null })
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }

  const shown = run('run-log.mjs', ['show', '--latest'], env)
  assert.strictEqual(shown.status, 0, shown.stderr)
  assert.strictEqual(JSON.parse(shown.stdout).kind, RUN_KIND.RUN)
  // sanitize --pr-draft 拿到非全量记录时要说明原因，而不是生成一份空证据的草稿
  const draft = run('run-log.mjs', ['sanitize', path.join(runsDir, readIndex(runsDir)[1].file), '--pr-draft'], env)
  assert.strictEqual(draft.status, 1)
  assert.match(draft.stderr, /不是全量运行/)

  // 只有体检记录时，--latest 要说「没有全量运行」，不能回显用法
  const only = tmpDir('only-audit')
  process.env.DSH_PFA_RUNS_DIR = only
  try {
    assert.ok(writeRunLog({ kind: RUN_KIND.AUDIT, time: new Date().toISOString(), plugin: { name: 'p-2', version: '1.0.0' }, audit: { overallScore: 40 }, tool: {} }, { toolDir: null }), '前置记录应写入')
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
  const none = run('run-log.mjs', ['show', '--latest'], { DSH_PFA_RUNS_DIR: only })
  assert.strictEqual(none.status, 1)
  assert.match(none.stderr, /没有全量运行记录/)
})

test('运行日志：会出结论的三个入口单独跑也留痕，种类正确（体检 / 环境 / 巡检）', () => {
  // plugin-audit
  const auditDir = tinyPlugin(tmpDir('entry-audit'), 'entry-audit-plugin')
  const auditRuns = tmpDir('entry-audit-runs')
  const a = run('plugin-audit.mjs', [auditDir, '--compact'], { DSH_PFA_RUNS_DIR: auditRuns })
  assert.strictEqual(a.status, 0, a.stderr)
  const [auditRec] = readIndex(auditRuns)
  assert.strictEqual(auditRec.kind, RUN_KIND.AUDIT)
  assert.strictEqual(auditRec.plugin, 'entry-audit-plugin')
  assert.strictEqual(typeof auditRec.auditScore, 'number')
  assert.ok(auditRec.priorityCounts && typeof auditRec.priorityCounts.P0 === 'number', '索引摘要应带 P0/P1 计数')
  assert.strictEqual(auditRec.phases.scan, null, '单独体检没跑代码扫描，phases.scan 必须是 null 而不是 ok')

  // env-doctor（带插件目录 → 记到该插件名下）
  const doctorRuns = tmpDir('entry-doctor-runs')
  const d = run('env-doctor.mjs', [auditDir, '--brief'], { DSH_PFA_RUNS_DIR: doctorRuns })
  assert.strictEqual(d.status, 0, d.stderr)
  const [doctorRec] = readIndex(doctorRuns)
  assert.strictEqual(doctorRec.kind, RUN_KIND.DOCTOR)
  assert.strictEqual(doctorRec.plugin, 'entry-audit-plugin')
  assert.ok(doctorRec.doctor && 'ghostHost' in doctorRec.doctor && 'activation' in doctorRec.doctor)

  // env-doctor（目录不是插件 → 不伪造插件名）
  const envRuns = tmpDir('entry-env-runs')
  const e = run('env-doctor.mjs', ['--brief'], { DSH_PFA_RUNS_DIR: envRuns }, tmpDir('not-a-plugin'))
  assert.strictEqual(e.status, 0, e.stderr)
  const [envRec] = readIndex(envRuns)
  assert.strictEqual(envRec.plugin, null, '非插件目录不应被当成一个插件')

  // fleet-sweep：一次巡检一条，不逐插件写
  const ws = tmpDir('entry-fleet')
  tinyPlugin(path.join(ws, 'p1'), 'fleet-entry-plugin')
  const fleetRuns = tmpDir('entry-fleet-runs')
  const f = run('fleet-sweep.mjs', [ws, '--json'], { DSH_PFA_RUNS_DIR: fleetRuns })
  assert.strictEqual(f.status, 0, f.stderr)
  const fleetRecs = readIndex(fleetRuns)
  assert.strictEqual(fleetRecs.length, 1, `一次巡检只写一条，实际 ${fleetRecs.length} 条`)
  assert.strictEqual(fleetRecs[0].kind, RUN_KIND.FLEET)
  assert.strictEqual(fleetRecs[0].plugin, null)
  assert.ok(fleetRecs[0].fleet && fleetRecs[0].fleet.total >= 1)
  assert.ok(Array.isArray(JSON.parse(fs.readFileSync(path.join(fleetRuns, fleetRecs[0].file), 'utf8')).fleet.broken))
})

test('运行日志：宿主内工具的记录带种类（体检→audit、环境探测→doctor），非插件目录不伪造插件名', async () => {
  const runsDir = tmpDir('inhost')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  const prevNoLog = process.env.DSH_PFA_NO_LOG
  process.env.DSH_PFA_RUNS_DIR = runsDir
  delete process.env.DSH_PFA_NO_LOG
  try {
    const { apply } = await import('../../lib/index.js')
    const registered = []
    const registeredTools = []
    apply(
      {
        provide() {},
        tools: { register(def) { registeredTools.push(def) } },
        inject(deps, cb) {
          cb({ commands: { register(def) { registered.push(def) } } })
        },
      },
      {},
    )
    const pluginDir = tinyPlugin(tmpDir('inhost-plugin'), 'inhost-plugin')
    const auditTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_audit')
    const doctorTool = registeredTools.find((t) => t.name === 'dsh_fast_adapt_doctor')
    await auditTool.execute({ pluginDir })
    await doctorTool.execute({ pluginDir })
    await doctorTool.execute({ pluginDir: tmpDir('inhost-empty') })

    // readIndex 按写入先后排列：体检 → 带插件的环境探测 → 非插件目录的环境探测
    const kinds = readIndex(runsDir).map((r) => `${r.kind}:${r.plugin}`)
    assert.deepStrictEqual(kinds, [
      `${RUN_KIND.AUDIT}:inhost-plugin`,
      `${RUN_KIND.DOCTOR}:inhost-plugin`,
      `${RUN_KIND.DOCTOR}:null`,
    ])
    assert.ok(readIndex(runsDir).every((r) => r.toolVersion === JSON.parse(fs.readFileSync(path.join(SCRIPTS, '..', 'package.json'), 'utf8')).version), '宿主内记录应带工具版本')
    assert.ok(readIndex(runsDir).every((r) => Boolean(r.toolCommit)), '通过 toolStamp() 写入的 audit/doctor 记录应补齐 toolCommit（不再全 null）')
    const firstBody = JSON.parse(fs.readFileSync(path.join(runsDir, readIndex(runsDir)[0].file), 'utf8'))
    assert.strictEqual('toolDir' in firstBody, false, '冗余顶层 toolDir 不应泄漏进落盘 JSON')
    assert.ok(firstBody.tool?.dir, 'tool.dir 应保留在规范字段内')
  } finally {
    if (prevNoLog !== undefined) process.env.DSH_PFA_NO_LOG = prevNoLog
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

test('run-log doctor：按插件去重取各自最近一次 run，不被单一插件连跑顶出视野', () => {
  const runsDir = tmpDir('correlate-dedupe')
  const logsDir = tmpDir('correlate-dedupe-logs')
  fs.writeFileSync(path.join(logsDir, 'dsh-web.log'), 'dsh web: http://127.0.0.1:3080/\n')
  const prevRuns = process.env.DSH_PFA_RUNS_DIR
  process.env.DSH_PFA_RUNS_DIR = runsDir
  try {
    const clean = { kind: RUN_KIND.RUN, scan: { findingCount: 0, bySeverity: [] }, smoke: { success: true }, typecheck: { status: 'ok' }, audit: { overallScore: 100 }, tool: {} }
    writeRunLog({ ...clean, time: '2026-12-18T01:00:00.000Z', plugin: { name: 'p-older', version: '1.0.0' } }, { toolDir: null })
    for (let i = 0; i < 25; i++) {
      writeRunLog({ ...clean, time: `2026-12-18T02:${String(i).padStart(2, '0')}:00.000Z`, plugin: { name: 'p-spam', version: '1.0.0' } }, { toolDir: null })
    }
    const report = correlateRuns({ limit: 5, logsDir })
    const names = report.plugins.map((p) => p.plugin)
    assert.ok(names.includes('p-spam') && names.includes('p-older'), `单一插件连跑 25 次不应把其它插件顶出窗口，实得：${JSON.stringify(names)}`)
  } finally {
    if (prevRuns === undefined) delete process.env.DSH_PFA_RUNS_DIR
    else process.env.DSH_PFA_RUNS_DIR = prevRuns
  }
})

// 放在本节最后、全自检最后：自检会拉起会写日志的入口，也会在个别用例里删掉
// DSH_PFA_RUNS_DIR。任何一处漏了隔离，结果都是往用户真实台账里塞测试记录，
// 而且提交前的钩子每跑一次就塞一次——这里用行数把它钉住。
test('运行日志：整套自检没有往用户真实台账写入', () => {
  const after = countRealIndex()
  assert.deepStrictEqual(after.blocked, [], `真实台账读不到（${after.blocked.join(', ')}）——守卫自己失效了，这次核对不算数`)
  assert.strictEqual(after.total, REAL_INDEX_BEFORE.total, '自检往真实运行日志写入了记录——检查新加的写入点是否继承了 DSH_PFA_RUNS_DIR 隔离')
})
