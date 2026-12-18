// fleet-audit-worker.mjs —— 舰队审计工作线程入口：在线程内跑 inspectPluginItem 纯审计半程。
// 主线程保留 auditCache（指纹读写）、applyCompat（落盘）与日志映射；线程只回传可序列化审计结果。
// 线程内不触碰全局缓存文件、不写运行日志，失败由主线程降级为同步重试（本文件只计算不管落盘）。
import { parentPort } from 'node:worker_threads'
import { auditPlugin } from '../plugin-audit.mjs'
import { checkBuild } from './engine.mjs'
import { BUILD_STATUS } from './run-states.mjs'

parentPort.on('message', (msg) => {
  const { id, dir, hostInfo, targetVersion, capabilities } = msg || {}
  try {
    const build = dir ? checkBuild(dir) : { ok: true, status: BUILD_STATUS.NOT_APPLICABLE }
    // auditPlugin 抛错不在线程内包装成插件 CRITICAL：外层统一回 ok:false，
    // 主线程丢弃预取结果并同步重试/走 auditToolFailure 披露，避免工具异常被当成插件结论缓存。
    const audit = dir ? auditPlugin(dir, { hostInfo: hostInfo || null, targetVersion: targetVersion || null, capabilities: capabilities || null }) : null
    const slim = audit && {
      overallScore: audit.overallScore, scores: audit.scores, findings: audit.findings,
      peerPatch: audit.peerPatch, compatPatch: audit.compatPatch,
      ...(audit.unreadablePatch ? { unreadablePatch: audit.unreadablePatch } : {}),
      ...(audit.unloadResidual ? { unloadResidual: true } : {}), ...(audit.hostBundled ? { hostBundled: true } : {}),
    }
    parentPort.postMessage({ id, ok: true, build, audit: slim })
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String(err?.message || err) })
  }
})
