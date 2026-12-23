// lib/index.js —— DSH 原生插件入口：提供 ctx.fastAdapt 服务、Agent 工具与可选 /fast-adapt 命令。
// 编排统一走 scripts/lib/engine.mjs，与 CLI 共享同一内核（方案一）。
import path from 'node:path'
import { auditPlugin } from '../scripts/plugin-audit.mjs'
import { probeEnvironment } from '../scripts/env-doctor.mjs'
import { discoverPlugins } from '../scripts/fleet-sweep.mjs'
import { runQuickSmoke } from '../scripts/quick-smoke.mjs'
import { writeRunLog, toolStamp, RUN_KIND } from '../scripts/lib/runlog.mjs'
import { readPackageJson } from '../scripts/lib/package-json.mjs'
import { checkPrBaseline } from '../scripts/lib/pr-gate.mjs'
import { analyzePlugin } from '../scripts/lib/engine.mjs'
import { healOverlays } from '../scripts/env-heal.mjs'
import { querySeams, resolveGuideRoot } from '../scripts/seams.mjs'
import { runWriteGate } from '../scripts/write-gate.mjs'

export const name = 'plugin-fast-adapt'
export const inject = ['tools']
export const Config = {
  type: 'object',
  properties: {
    defaultTarget: { type: 'string', description: '默认目标宿主版本（audit / batch 未显式指定时使用）' },
    autoHealDryRun: { type: 'boolean', default: true },
  },
  '~standard': { version: 1, vendor: 'schemastery', validate: (val) => ({ value: val || {} }) },
}

const omitNullish = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null))
const textBlocks = (text) => [{ type: 'text', text }]
const resolveTarget = (explicit, config) => explicit || config?.defaultTarget || undefined

export function apply(ctx, config = {}) {
  const service = {
    audit: (dir, opts) => auditPlugin(dir, { targetVersion: resolveTarget(opts?.targetVersion, config), ...opts }),
    doctor: (dir, opts) => probeEnvironment(dir, opts),
    smoke: (dir) => runQuickSmoke(dir),
    fleet: (roots = [process.cwd()], opts) => discoverPlugins(Array.isArray(roots) ? roots : [roots], opts),
    heal: (opts = {}) => healOverlays({ dryRun: config?.autoHealDryRun !== false && !opts.apply, includeHigh: Boolean(opts.includeHigh) }),
    seams: (query, opts = {}) => {
      const guideRootInfo = opts.guideRoot ? null : resolveGuideRoot({ hostVersion: resolveTarget(opts.hostVersion, config) })
      return querySeams(query, { guideRootInfo, persistIndex: true, ...opts })
    },
    gate: (dir, opts = {}) => runWriteGate(dir, opts),
  }
  if (typeof ctx.provide === 'function') ctx.provide('fastAdapt', service)

  const recordRun = (pluginDir, { audit = null, smoke = null, doctor = null } = {}) => {
    try {
      const dir = pluginDir ? path.resolve(pluginDir) : null
      const pkg = dir ? readPackageJson(dir) : null
      writeRunLog({
        kind: doctor ? RUN_KIND.DOCTOR : audit ? RUN_KIND.AUDIT : RUN_KIND.SMOKE,
        time: new Date().toISOString(),
        source: 'in-host-plugin',
        ...toolStamp(),
        plugin: pkg?.name ? { name: pkg.name, version: pkg.version ?? null, dir } : null,
        subject: pkg?.name ? null : 'dir',
        host: { version: doctor ? (doctor.globalDsh?.version ?? doctor.desktopApp?.hostVersion ?? null) : null },
        audit: audit ? { overallScore: audit.overallScore, priorityCounts: audit.priorityCounts } : null,
        smoke: smoke ? { success: smoke.success, registeredToolsCount: smoke.registeredToolsCount ?? smoke.registeredTools?.length ?? 0 } : null,
        doctor: doctor ? { ghostHost: doctor.ghostHost?.verdict ?? null, overlayFindings: doctor.overlayFindings?.length ?? 0, falseGreen: doctor.falseGreen?.count ?? 0, activation: doctor.activation?.verdict ?? null } : null,
      })
    } catch {}
  }

  if (ctx.tools?.register) {
    const defineTool = ({ execute, ...spec }) => ctx.tools.register({
      ...spec,
      execute: async (input) => omitNullish(await execute(input)),
    })
    defineTool({
      name: 'dsh_fast_adapt_audit',
      description: '审查指定 DSH 插件的防御性架构、生命周期泄漏与宿主兼容性，输出 P0/P1 阻断项、紧凑报告与默认修补计划',
      parameters: { type: 'object', properties: { pluginDir: { type: 'string', description: '插件绝对路径，缺省为当前工作区' }, targetVersion: { type: 'string', description: '目标宿主版本' } } },
      output: {
        schema: { type: 'object', properties: { plugin: { type: 'string' }, overallScore: { type: 'number' }, scores: { type: 'object' }, priorityCounts: { type: 'object' }, blockers: { type: 'array' }, fixPlan: { type: 'object' } } },
        render: (_args, r) => textBlocks(`[Fast-Adapt] 插件: ${r.plugin} | 得分: ${r.overallScore}/100 (P0阻断: ${r.priorityCounts?.P0 ?? 0}, P1风险: ${r.priorityCounts?.P1 ?? 0})`),
      },
      execute: async ({ pluginDir, targetVersion } = {}) => {
        const target = pluginDir || process.cwd()
        const analysis = await analyzePlugin(target, { targetVersion: resolveTarget(targetVersion, config), offline: true, noSmoke: true, skipTypesDiff: true })
        const report = analysis.auditReport
        recordRun(target, { audit: report })
        return {
          plugin: report.plugin, overallScore: report.overallScore, scores: report.scores, priorityCounts: report.priorityCounts,
          blockers: report.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1'),
          ...(analysis.fixPlan?.hasChanges ? { fixPlan: analysis.fixPlan } : {}),
        }
      },
    })
    defineTool({
      name: 'dsh_fast_adapt_doctor',
      description: '探测本机 DSH 宿主版本、桌面 APP 错配、覆盖层异常与目标插件激活就绪度（只读）',
      parameters: { type: 'object', properties: { pluginDir: { type: 'string', description: '目标插件绝对路径，缺省只查宿主环境' } } },
      output: {
        schema: { type: 'object', properties: { hostVersion: { type: 'string' }, nodeRuntime: { type: 'string' }, desktopHostVersion: { type: 'string' }, cuaReadiness: { type: 'string' }, overlayFindings: { type: 'number' }, ghostHostVerdict: { type: 'string' }, activation: { type: 'string' }, prBaseline: { type: 'string' } } },
        render: (_args, r) => textBlocks(`[Fast-Adapt Doctor] 宿主: ${r.hostVersion || '未知'} | Node: ${r.nodeRuntime || 'unknown'} | 桌面APP: ${r.desktopHostVersion || '无'} | CUA: ${r.cuaReadiness || 'unknown'} | 覆盖层问题: ${r.overlayFindings ?? 0} | 幽灵宿主: ${r.ghostHostVerdict || 'unknown'} | 激活: ${r.activation || 'N/A'}${r.prBaseline ? ` | PR基线: ${r.prBaseline}` : ''}`),
      },
      execute: async ({ pluginDir } = {}) => {
        const env = probeEnvironment(pluginDir || null)
        recordRun(pluginDir || null, { doctor: env })
        const pr = pluginDir ? checkPrBaseline(pluginDir, { offline: true, checkNpm: false }) : null
        return { hostVersion: env.globalDsh?.version, nodeRuntime: env.nodeRuntime?.verdict || 'unknown', desktopHostVersion: env.desktopApp?.hostVersion, cuaReadiness: env.cua?.verdict || 'unknown', overlayFindings: env.overlayFindings?.length ?? 0, ghostHostVerdict: env.ghostHost?.verdict || 'unknown', activation: env.activation?.verdict || 'N/A', prBaseline: pr?.status }
      },
    })
    defineTool({
      name: 'dsh_fast_adapt_smoke',
      description: '对指定 DSH 插件执行内存态冒烟验证（检验入口解析、inject 契约与工具注册）',
      parameters: { type: 'object', properties: { pluginDir: { type: 'string', description: '插件绝对路径，缺省为当前工作区' } } },
      output: {
        schema: { type: 'object', properties: { success: { type: 'boolean' }, entry: { type: 'string' }, registeredToolsCount: { type: 'number' }, undeclaredInjectAccess: { type: 'array' }, error: { type: 'string' } } },
        render: (_args, r) => textBlocks(r.success ? `[Fast-Adapt Smoke] 通过 (${r.entry || 'lib/index.js'}, 注册工具 ${r.registeredToolsCount ?? 0} 个)` : `[Fast-Adapt Smoke] 失败: ${r.error || '未知错误'}`),
      },
      execute: async ({ pluginDir } = {}) => {
        const target = pluginDir || process.cwd(), smoke = await runQuickSmoke(target)
        recordRun(target, { smoke })
        return { success: Boolean(smoke.success), entry: smoke.entry, registeredToolsCount: smoke.registeredTools?.length ?? 0, undeclaredInjectAccess: smoke.undeclaredInjectAccess ?? [], error: smoke.error }
      },
    })
    defineTool({
      name: 'dsh_fast_adapt_batch',
      description: '单回合批量审查、冒烟并可选修补多个 DSH 插件（共享内核：本地指南扫描、每插件独立激活探测、CUA 验收单）',
      parameters: {
        type: 'object',
        properties: {
          pluginDirs: { type: 'array', items: { type: 'string' }, description: '插件绝对路径列表，缺省为当前工作区' },
          targetVersion: { type: 'string', description: '目标宿主版本' },
          fix: { type: 'boolean', description: '是否生成确定性修补计划（默认 false）' },
          apply: { type: 'boolean', description: '与 fix 联用，先备份再落盘（默认 false）' },
        },
      },
      output: {
        schema: { type: 'object', properties: { hostVersion: { type: 'string' }, cuaReadiness: { type: 'string' }, total: { type: 'number' }, passed: { type: 'number' }, failed: { type: 'number' }, results: { type: 'array' } } },
        render: (_args, r) => textBlocks(`[Fast-Adapt Batch] 宿主: ${r.hostVersion || '未知'} | CUA: ${r.cuaReadiness || 'unknown'} | 共 ${r.total} 个（通过 ${r.passed}，阻断 ${r.failed}）`),
      },
      execute: async ({ pluginDirs, targetVersion, fix = false, apply: doApply = false } = {}) => {
        const dirs = Array.isArray(pluginDirs) && pluginDirs.length ? pluginDirs : [process.cwd()]
        const baseEnv = probeEnvironment(null, { skipProcesses: true })
        const hostVer = resolveTarget(targetVersion, config) || baseEnv.globalDsh?.version || null
        const shared = { baseEnv, skipTsconfig: true, guideCache: new Map(), curSig: null }
        // 串行逐个分析：auditPlugin/scanPlugin 为单线程同步 CPU 计算，Promise.all 并行只会阻塞事件循环，
        // 把并发中其它插件的异步 import() 墙钟耗时拉长，误触 smoke-slow-boot P1 假阳性（2026-12-20 实测）。
        const results = []
        for (const dir of dirs) {
          try {
            const analysis = await analyzePlugin(dir, {
              targetVersion: hostVer, offline: true, localGuidesOnly: true, noSmoke: false,
              fix, applyFix: doApply, skipTypesDiff: true, shared,
            })
            const { pluginPkg, auditReport: audit, smokeResult: smoke, scanResult, env } = analysis
            const p0 = audit?.priorityCounts?.P0 ?? 0, p1 = audit?.priorityCounts?.P1 ?? 0
            const scanBlockers = scanResult?.criticalOrHigh ?? 0
            const ok = Boolean(smoke?.success) && p0 + p1 + scanBlockers === 0
            recordRun(dir, { audit, smoke })
            results.push(omitNullish({
              plugin: audit?.plugin || pluginPkg?.name || path.basename(dir), dir: path.resolve(dir), ok,
              overallScore: audit?.overallScore, p0, p1,
              scan: scanResult ? { findingCount: scanResult.findingCount, criticalOrHigh: scanBlockers, coverageComplete: Boolean(scanResult.guideVersionsAvailable?.length) } : undefined,
              smokeOk: Boolean(smoke?.success), smokeError: smoke?.success === false ? smoke.error : undefined,
              fix: fix ? analysis.fixReport : undefined,
              cuaVerify: analysis.cuaVerifyPlan || undefined,
              activation: env.activation?.verdict || undefined,
            }))
          } catch (err) {
            results.push({ plugin: path.basename(String(dir || 'unknown')), dir: path.resolve(String(dir || '.')), ok: false, error: err?.message || String(err) })
          }
        }
        const passed = results.filter((r) => r.ok).length
        return { hostVersion: baseEnv.globalDsh?.version, cuaReadiness: baseEnv.cua?.verdict || 'unknown', total: results.length, passed, failed: results.length - passed, results }
      },
    })
    defineTool({
      name: 'dsh_fast_adapt_seams',
      description: '接缝查询（适配默认第一步）：查包名或 API 符号在官方指南、能力接缝表与本机宿主符号索引里的三源结论',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要查询的包名或 API 符号（如 ctx.tools、ToolRegistry、@deepseek-ai/dsh-tools）' },
          hostVersion: { type: 'string', description: '可选：指南侧参考宿主版本' },
          verifyIndex: { type: 'boolean', description: '可选：是否强制全量重校索引指纹（默认 false 走快速校验）' },
        },
        required: ['query'],
      },
      output: {
        schema: { type: 'object', properties: { query: { type: 'string' }, verdict: { type: 'string' }, conclusion: { type: 'string' }, hostStatus: { type: 'string' }, guideState: { type: 'string' }, evidence: { type: 'array' } } },
        render: (_args, r) => textBlocks(`[Fast-Adapt Seams] ${r.query} | 宿主: ${r.hostStatus || 'unknown'} | 结论: ${r.conclusion || '无结论'}`),
      },
      execute: async ({ query, hostVersion, verifyIndex = false } = {}) => {
        const guideRootInfo = resolveGuideRoot({ hostVersion: resolveTarget(hostVersion, config) })
        const res = querySeams(query, { guideRootInfo, persistIndex: true, verifyIndex: Boolean(verifyIndex) })
        return {
          query: res.query,
          verdict: res.conclusion?.verdict || 'unknown',
          conclusion: res.conclusion?.text || '',
          hostStatus: res.hostEvidence?.status || 'unknown',
          guideState: res.guide?.state || 'no-root',
          evidence: res.hostEvidence?.evidence || [],
        }
      },
    })
    defineTool({
      name: 'dsh_fast_adapt_gate',
      description: '运行六门插件出生证体检（entry/manifest/naming/secrets/smoke/code-scan-critical），硬门禁自动判、软指标透传',
      parameters: {
        type: 'object',
        properties: {
          pluginDir: { type: 'string', description: '插件绝对路径，缺省为当前工作区' },
          skipSmoke: { type: 'boolean', description: '是否跳过内存冒烟（默认 false）' },
          includeTests: { type: 'boolean', description: '密钥门是否含入测试与夹具文件（默认 false）' },
        },
      },
      output: {
        schema: { type: 'object', properties: { plugin: { type: 'string' }, verdict: { type: 'string' }, passed: { type: 'number' }, failed: { type: 'number' }, hardGates: { type: 'array' } } },
        render: (_args, r) => textBlocks(`[Fast-Adapt Gate] ${r.plugin} → ${r.verdict} (通过 ${r.passed ?? 0}，失败 ${r.failed ?? 0})`),
      },
      execute: async ({ pluginDir, skipSmoke = false, includeTests = false } = {}) => {
        const target = pluginDir || process.cwd()
        const res = await runWriteGate(target, { skipSmoke: Boolean(skipSmoke), includeTests: Boolean(includeTests) })
        const passed = res.hardGates.filter((g) => g.pass).length
        return {
          plugin: res.plugin,
          verdict: res.verdict,
          passed,
          failed: res.hardGates.length - passed,
          hardGates: res.hardGates.map((g) => ({ gate: g.gate, pass: g.pass, detail: g.detail })),
        }
      },
    })
  }

  let commandDisposers = [], boundCommands = null
  const clearCommands = () => {
    for (const d of commandDisposers) if (typeof d === 'function') d()
    commandDisposers = []; boundCommands = null
  }
  const resolveArgs = ({ rawInput, args } = {}) => {
    const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
    return raw ? raw.split(/\s+/) : (Array.isArray(args) ? args.filter(Boolean) : [])
  }
  const registerCommands = (commands) => {
    if (!commands?.register || commands === boundCommands) return
    clearCommands(); boundCommands = commands
    commandDisposers = [
      commands.register({
        definitionId: 'plugin-fast-adapt:fast-adapt', name: 'fast-adapt',
        description: '运行快速适配诊断（支持 doctor [目录] / smoke [目录] / seams <符号> / gate [目录] / [目录]）',
        handler: async (input = {}) => {
          const [sub, arg1] = resolveArgs(input)
          if (sub === 'doctor') {
            const env = probeEnvironment(arg1 || null); recordRun(arg1 || null, { doctor: env })
            return { kind: 'success', text: `[Fast-Adapt Doctor] 宿主: ${env.globalDsh?.version || '未知'} | 覆盖层问题: ${env.overlayFindings?.length ?? 0} | 幽灵宿主: ${env.ghostHost?.verdict || 'unknown'} | 激活: ${env.activation?.verdict || 'N/A'}` }
          }
          if (sub === 'smoke') {
            const dir = arg1 || process.cwd(), smoke = await runQuickSmoke(dir); recordRun(dir, { smoke })
            return { kind: smoke.success ? 'success' : 'error', text: smoke.success ? `[Fast-Adapt Smoke] 通过 (${smoke.entry || 'lib/index.js'}, 工具 ${smoke.registeredTools?.length ?? 0} 个)` : `[Fast-Adapt Smoke] 失败: ${smoke.error || '未知错误'}` }
          }
          if (sub === 'seams') {
            if (!arg1) return { kind: 'error', text: '用法: /fast-adapt seams <包名或 API 符号>' }
            const res = service.seams(arg1)
            return { kind: 'success', text: `[Fast-Adapt Seams] ${res.query} | 宿主: ${res.hostEvidence?.status || 'unknown'} | 结论: ${res.conclusion?.text || '无结论'}` }
          }
          if (sub === 'gate') {
            const dir = arg1 || process.cwd(), res = await service.gate(dir)
            const passed = res.hardGates.filter((g) => g.pass).length
            return { kind: res.verdict === 'pass' ? 'success' : 'error', text: `[Fast-Adapt Gate] ${res.plugin} → ${res.verdict} (通过 ${passed}，失败 ${res.hardGates.length - passed})` }
          }
          const dir = sub || process.cwd(), audit = auditPlugin(dir, { targetVersion: resolveTarget(undefined, config) }); recordRun(dir, { audit })
          return { kind: 'success', text: `[Fast-Adapt] 插件: ${audit.plugin} | 得分: ${audit.overallScore}/100 (P0阻断: ${audit.priorityCounts.P0}, P1风险: ${audit.priorityCounts.P1})` }
        },
      }),
      commands.register({
        definitionId: 'plugin-fast-adapt:fast-audit', name: 'fast-audit', description: '审查插件防御性架构与生命周期',
        handler: async (input = {}) => {
          const dir = resolveArgs(input)[0] || process.cwd(), audit = auditPlugin(dir, { targetVersion: resolveTarget(undefined, config) }); recordRun(dir, { audit })
          const blockers = audit.findings.filter((f) => f.priority === 'P0' || f.priority === 'P1')
          return {
            kind: 'success',
            text: !blockers.length
              ? `[Fast-Audit] ${audit.plugin} 架构审核通过 (得分: ${audit.overallScore})，无 P0/P1 阻断项`
              : `[Fast-Audit] ${audit.plugin} 发现 ${blockers.length} 个阻断项:\n${blockers.map((b) => `• [${b.priority}] ${b.title} (${b.file})`).join('\n')}`,
          }
        },
      }),
    ]
  }
  const syncCommands = (c) => (c?.register ? registerCommands(c) : clearCommands())
  syncCommands(typeof ctx.get === 'function' ? ctx.get('commands') : ctx.commands)
  if (typeof ctx.on === 'function') ctx.on('internal/service', (n, c) => { if (n === 'commands') syncCommands(c) })
  if (typeof ctx.effect === 'function') ctx.effect(() => clearCommands, 'plugin-fast-adapt commands')
  else return clearCommands
}
