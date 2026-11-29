// lib/runlog.mjs —— 运行日志层（Argo 式本地日志，2026-10-25 实测复盘新增）。
//
// 为什么要有日志：本轮适配 taxue-dsh-artisan 时跑了 skills 目录的滞后拷贝，
// 包锚点语义门（真源已修）不在场，产出 4 个本不该出现的 critical 误报——
// 没有运行日志，这类「跑的不是哪版工具」完全不可观测。
//
// 设计取舍（奥卡姆）：
//   - 一次运行一个自包含 JSON + index.jsonl 一行摘要。分析跨运行趋势走 index，
//     复盘单次细节走 run 文件，不引入数据库。
//   - 日志只落本机；台账根走 ~/.local/state（要按保留期留存的运行史），可再生的
//     dist-tags 缓存与 harness 指南快照仍走 ~/.cache（guide-sync.mjs）。
//   - 对外反馈用 sanitize() 脱敏：home 前缀、用户名、机器名、插件绝对路径。
//   - 哪些入口留痕：会对一个插件或一套环境给出结论的入口都写（run / audit /
//     smoke / doctor / fleet，见 RUN_KIND）。code-scan、quick-smoke、standards-scan
//     这类单阶段工具是 run 的零件，单独跑不记——否则一次编排会在索引里变成五条。
//     2026-11-29 复盘：此前只有 run.mjs 与宿主内工具写日志，近三轮发布的「实测」
//     在台账里完全不可见，就是这条边界没定。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { gitChildEnv } from './proc-env.mjs'
import { readPackageJson } from './package-json.mjs'
import { phasesOf, summaryOf, STAGE_STATUS, SMOKE_STATUS, TYPECHECK_STATUS } from './run-states.mjs'

// 日志根可注入（DSH_PFA_RUNS_DIR）：self-test 用临时目录，不写真实用户缓存。
// 默认根走 XDG_STATE 而非 ~/.cache——台账是有保留期的运行史不是可再生缓存，
// 放 ~/.cache 会被本机清理工具整目录扫掉（2026-10-26 实测：历史台账全失，
// 90 天保留策略形同虚设）。旧根有数据时一次性搬过来，失败静默降级——
// 日志是增益不是依赖，磁盘只读时审计流程本身照常出结果。
const DEFAULT_LOG_ROOT = path.join(os.homedir(), '.local', 'state', 'dsh-plugin-fast-adapt', 'runs')
const LEGACY_LOG_ROOT = path.join(os.homedir(), '.cache', 'dsh-plugin-fast-adapt', 'runs')

export function migrateLogRoot(root, legacyRoot = LEGACY_LOG_ROOT) {
  try {
    if (legacyRoot === root || !fs.existsSync(legacyRoot)) return false
    if (fs.readdirSync(legacyRoot).length === 0) return false
    if (fs.existsSync(root)) {
      if (fs.readdirSync(root).length > 0) return false
      fs.rmdirSync(root)
    }
    fs.mkdirSync(path.dirname(root), { recursive: true })
    fs.renameSync(legacyRoot, root)
    return true
  } catch {
    return false
  }
}

export function getLogRoot() {
  if (process.env.DSH_PFA_RUNS_DIR) return process.env.DSH_PFA_RUNS_DIR
  migrateLogRoot(DEFAULT_LOG_ROOT)
  return DEFAULT_LOG_ROOT
}

// 不看环境变量的真实台账根（现根 + 旧根）。自检末节用它核对「跑完整套自检，
// 用户真实台账一行没多」——只看现根不够，旧根数据在自检中途被搬过来也会让行数变。
export function realLogRoots() {
  return [DEFAULT_LOG_ROOT, LEGACY_LOG_ROOT]
}

/**
 * 运行记录的种类：这条记录是哪类入口留下的。
 *
 * 为什么要有它：所有记录进同一份 index.jsonl，而消费方只认其中一种——
 * run.mjs 的极速路径复用「上次全量通过」，run-log doctor 核对「最近一次 run
 * 的扫描结论」。一条只做了体检的记录如果和全量运行长得一样，就会顶掉真正的
 * 上次运行：list 显示「命中 ?」，更坏的情况是被当成可复用的健康结论。
 * 种类字段让「这条记录能回答什么问题」在数据上可分。
 */
export const RUN_KIND = Object.freeze({
  /** run.mjs 全量编排（含账本直通）。唯一可被极速路径复用、进 doctor 交叉核对的种类。 */
  RUN: 'run',
  /** plugin-audit：只做架构体检，没跑代码扫描与冒烟。 */
  AUDIT: 'audit',
  /** 宿主内冒烟子命令：只验装载。 */
  SMOKE: 'smoke',
  /** env-doctor：只探测宿主环境与启用就绪度。 */
  DOCTOR: 'doctor',
  /** fleet-sweep：一次全域巡检一条，插件为空，明细在 record.fleet。 */
  FLEET: 'fleet',
})

/**
 * 记录的种类。旧记录没有 kind 字段：带 source 的是宿主内工具留下的
 * （只体检或只冒烟，从没跑过代码扫描），其余都是 run.mjs 的。
 * @param {object} rec 索引摘要或运行记录
 * @returns {string}
 */
export function runKindOf(rec) {
  if (rec?.kind) return rec.kind
  return rec?.source ? RUN_KIND.AUDIT : RUN_KIND.RUN
}

/** 是否全量运行记录（极速路径复用与 doctor 交叉核对只认这一种）。 */
export function isFullRun(rec) {
  return runKindOf(rec) === RUN_KIND.RUN
}

/** 本工具仓根目录。各入口写日志时共用，不在每个入口各算一遍。 */
const TOOL_ROOT = path.resolve(import.meta.dirname, '..', '..')

/**
 * 本工具的身份，形状与 writeRunLog 的入参对齐，入口里直接展开：
 *   writeRunLog({ kind, time, plugin, ..., ...toolStamp() })
 * 下游技能拷贝没有 package.json 时版本为 null，由 commit 与目录兜底可观测。
 */
export function toolStamp() {
  return { tool: { version: readPackageJson(TOOL_ROOT)?.version ?? null }, toolDir: TOOL_ROOT }
}

function indexFile() {
  return path.join(getLogRoot(), 'index.jsonl')
}

function toolCommit(toolDir) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { env: gitChildEnv().env, cwd: toolDir, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

// 工具仓是否带未提交改动。version 取自工作树 package.json、commit 取自 HEAD，
// 两者来源不绑定：版本先改后提交时会出现「新版本号 × 旧 commit」的拆对
// （2026-10-25 实录 0.1.0@83bd444）。dirty 标记让这类拆对可识别。
// 非 git 目录返回 null（探测失败不伪造）。
function toolDirty(toolDir) {
  try {
    return execFileSync('git', ['status', '--porcelain'], { env: gitChildEnv().env, cwd: toolDir, encoding: 'utf8' }).trim().length > 0
  } catch {
    return null
  }
}

// 保留策略：runs/ 只增不减会无限累积；写日志时顺带清掉保留期前的旧运行
// （文件按 mtime 判定，index 同步剔除对应行）。now 可注入供自检。
// 删除动作全部内部 try/catch——清理失败不影响日志写入本身。
const RETENTION_DAYS = 90
export function pruneRuns(root = getLogRoot(), { retentionDays = RETENTION_DAYS, now = Date.now() } = {}) {
  const cutoff = now - retentionDays * 86400_000
  let names = []
  try {
    names = fs.readdirSync(root)
  } catch {
    return { pruned: [] }
  }
  const pruned = []
  for (const name of names) {
    if (name === 'index.jsonl') continue
    const file = path.join(root, name)
    try {
      if (fs.statSync(file).mtimeMs < cutoff) {
        fs.rmSync(file)
        pruned.push(name)
      }
    } catch {}
  }
  if (pruned.length) {
    try {
      const index = path.join(root, 'index.jsonl')
      const lines = fs.readFileSync(index, 'utf8').split('\n').filter(Boolean)
      const kept = lines.filter((line) => {
        try {
          return !pruned.includes(JSON.parse(line).file)
        } catch {
          return true
        }
      })
      fs.writeFileSync(index, kept.length ? `${kept.join('\n')}\n` : '')
    } catch {}
  }
  return { pruned }
}

// 写一次运行日志：返回 { file, index }。失败静默降级（日志是增益不是依赖，
// 磁盘只读时审计流程本身照常出结果）。
//
// payload.kind 记录种类（RUN_KIND），缺省按旧形状推断；payload.subject 是
// 没有具体插件时用于文件名的短标签（如 fleet / env）。
// DSH_PFA_NO_LOG=1 在这里统一拦——此前只有宿主内工具自己判这个开关，
// 「不写日志」是不是所有写入点都认，取决于每个调用方记不记得。
// now 可注入（自检用）：文件名带毫秒时间戳，同一插件同一毫秒写两条会重名。
export function writeRunLog(payload, { toolDir, now = new Date() } = {}) {
  if (process.env.DSH_PFA_NO_LOG === '1') return null
  try {
    const root = getLogRoot()
    fs.mkdirSync(root, { recursive: true })
    const stamp = now.toISOString().replace(/[:.]/g, '-')
    const kind = runKindOf(payload)
    // 文件名里的插件名只留安全字符：带 scope 的包名（@a/b）直接拼路径会落进
    // 不存在的子目录，整条日志被下面的 catch 静默吞掉。
    const plugin = payload.plugin?.name || payload.subject || 'unknown'
    const base = `${stamp}-${String(plugin).replace(/[^\w.-]/g, '_')}`
    let file = path.join(root, `${base}.json`)
    // 重名就加序号，绝不覆盖：索引是追加的，覆盖明细文件等于索引里留下一条
    // 指向别人内容的记录（宿主内「体检 + 冒烟」连续留痕时能撞上）。
    for (let n = 2; fs.existsSync(file); n++) file = path.join(root, `${base}-${n}.json`)
    const record = {
      ...payload,
      kind,
      tool: {
        name: 'plugin-fast-adapt',
        version: payload.tool?.version ?? null,
        dir: toolDir ?? null,
        commit: toolDir ? toolCommit(toolDir) : null,
        dirty: toolDir ? toolDirty(toolDir) : null,
      },
      machine: { platform: process.platform, node: process.version },
    }
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`)
    const summary = {
      file: path.basename(file),
      time: record.time,
      kind,
      toolVersion: record.tool.version,
      toolCommit: record.tool.commit,
      toolDirty: record.tool.dirty,
      plugin: record.plugin?.name ?? null,
      pluginVersion: record.plugin?.version ?? null,
      hostVersion: record.host?.version ?? null,
      window: record.window ?? null,
      verdict: record.version?.verdict ?? null,
      phases: phasesOf(record),
      ...summaryOf(record),
      // 各类记录自己的结论。run 的这两项为 null：全量运行的结论在 phases 与命中数里。
      priorityCounts: record.audit?.priorityCounts ?? null,
      doctor: record.doctor
        ? {
            ghostHost: record.doctor.ghostHost ?? null,
            overlayFindings: record.doctor.overlayFindings ?? null,
            falseGreen: record.doctor.falseGreen ?? null,
            activation: record.doctor.activation ?? null,
          }
        : null,
      fleet: record.fleet?.counts ?? null,
      durationMs: record.durationMs ?? null,
    }
    fs.appendFileSync(indexFile(), `${JSON.stringify(summary)}\n`)
    try {
      pruneRuns(root)
    } catch {}
    return { file, index: indexFile() }
  } catch {
    return null
  }
}

/**
 * 读索引摘要，新的在前。
 * @param {number} limit 最多取几条
 * @param {{ kinds?: string[] }} [opts] 只取这些种类；缺省取全部
 */
export function listRuns(limit = 20, { kinds } = {}) {
  const index = indexFile()
  if (!fs.existsSync(index)) return []
  const lines = fs.readFileSync(index, 'utf8').split('\n').filter(Boolean)
  const wanted = kinds ? new Set(kinds) : null
  return lines
    .filter((line) => {
      if (!wanted) return true
      try {
        return wanted.has(runKindOf(JSON.parse(line)))
      } catch {
        return false
      }
    })
    .slice(-limit)
    .reverse()
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return { file: line, parseError: true }
      }
    })
}

// 查询指定插件最近一条成功的**全量运行**记录。
// 只做过体检/冒烟/环境探测的记录不算：它们没跑代码扫描，「通过」的含义不同，
// 复用它们的结论等于跳过本该做的扫描。
export function getLatestSuccessfulRun(pluginName, { root } = {}) {
  const index = root ? path.join(root, 'index.jsonl') : indexFile()
  if (!fs.existsSync(index)) return null
  const lines = fs.readFileSync(index, 'utf8').split('\n').filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const rec = JSON.parse(lines[i])
      if (
        isFullRun(rec) &&
        rec.plugin === pluginName &&
        rec.phases?.scan !== STAGE_STATUS.ERROR &&
        rec.phases?.smoke !== SMOKE_STATUS.FAIL &&
        rec.smoke !== false &&
        rec.typecheck !== TYPECHECK_STATUS.FAIL &&
        (rec.criticalOrHigh ?? 0) === 0
      ) {
        return rec
      }
    } catch {}
  }
  return null
}

// 检查插件源码目录自指定时间点以来是否未被修改（极速 mtime 探测，排除 node_modules/.git/dist）
const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', '.trash', 'coverage', 'tmp'])

export function isPluginUnmodifiedSince(pluginDir, sinceIsoTime) {
  const sinceMs = typeof sinceIsoTime === 'number' ? sinceIsoTime : new Date(sinceIsoTime).getTime()
  if (isNaN(sinceMs)) return false

  const check = (dir, depth = 0) => {
    if (depth > 5) return true
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || SKIP_SCAN_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      try {
        const st = fs.statSync(full)
        if (st.mtimeMs > sinceMs) return false
        if (ent.isDirectory()) {
          if (!check(full, depth + 1)) return false
        }
      } catch {
        return false
      }
    }
    return true
  }

  // 先检查 package.json
  try {
    const pkgStat = fs.statSync(path.join(pluginDir, 'package.json'))
    if (pkgStat.mtimeMs > sinceMs) return false
  } catch {
    return false
  }

  return check(pluginDir, 0)
}

// id 可以是索引里的 file 名、完整路径或其前缀
export function resolveRunFile(id) {
  if (path.isAbsolute(id) && fs.existsSync(id)) return id
  const direct = path.join(getLogRoot(), id)
  if (fs.existsSync(direct)) return direct
  if (fs.existsSync(indexFile())) {
    const hit = fs.readFileSync(indexFile(), 'utf8').split('\n').filter(Boolean).find((line) => line.includes(id))
    if (hit) {
      try {
        const name = JSON.parse(hit).file
        const candidate = path.join(getLogRoot(), name)
        if (fs.existsSync(candidate)) return candidate
      } catch {}
    }
  }
  return null
}

// Windows 上 Temp 等路径常以 8.3 短名出现（RUNNER~1 一类），home 的字面量与
// realpath 都是长名——日志里的短名路径两个形态都匹配不上，脱敏后仍带真实
// 用户名前缀。短名要问系统要（GetShortPathName，借 cmd 的 %~sI），拿不到就
// 放弃（8.3 被禁用时 %~sI 原样返回长名），POSIX 直接跳过。
function homeShortForm(home) {
  if (process.platform !== 'win32') return null
  try {
    const out = execFileSync(`for %I in ("${home}") do @echo %~sI`, { encoding: 'utf8', shell: true }).trim()
    return out && out !== home ? out : null
  } catch {
    return null
  }
}

// home 路径的全部形态：字面量、realpath（macOS /var→/private/var）、Windows
// 8.3 短名。sanitizeText 与自检共用这一份清单，测试按它逐形态断言。
export function homePathForms() {
  const home = os.homedir()
  const forms = new Set([home])
  try {
    forms.add(fs.realpathSync(home))
  } catch {}
  const short = homeShortForm(home)
  if (short) forms.add(short)
  return [...forms].filter((f) => f && f !== '/')
}

// 脱敏：替换 home 前缀、用户名、机器名、用户邮箱形态的 token。
// 规则刻意保守——只动确定是身份信息的部分，目录结构和文件名保留，方便对照。
export function sanitizeText(text) {
  const user = path.basename(os.homedir())
  let out = String(text)
  // 顺序要紧：realpath 形态（/private/var/...）以字面量 home（/var/...）为后缀，
  // 先替换短的会把长的切成 '/private~'，前缀照样漏出去。按长度降序替换。
  for (const form of homePathForms().sort((a, b) => b.length - a.length)) {
    out = out.split(form).join('~')
  }
  if (user && user.length > 2) out = out.split(user).join('<user>')
  try {
    const host = os.hostname()
    if (host) out = out.split(host).join('<host>')
  } catch {}
  out = out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '<email>')
  return out
}

export function sanitizeRun(runFile) {
  const raw = fs.readFileSync(runFile, 'utf8')
  return sanitizeText(raw)
}
