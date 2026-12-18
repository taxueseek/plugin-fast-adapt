// lib/run-states.mjs —— 流水线与诊断状态词表单一真源。
export const STAGE_STATUS = Object.freeze({ OK: 'ok', SKIPPED: 'skipped', ERROR: 'error' })
export const TYPECHECK_STATUS = Object.freeze({ OK: 'ok', SKIPPED: 'skipped', FAIL: 'fail' })
export const SMOKE_STATUS = Object.freeze({ OK: 'ok', SKIPPED: 'skipped', FAIL: 'fail', ERROR: 'error' })
export const REAL_SMOKE_STATUS = Object.freeze({ OK: 'ok', SKIPPED: 'skipped', FAIL: 'fail', INCONCLUSIVE: 'inconclusive' })
export const BUILD_STATUS = Object.freeze({ NOT_APPLICABLE: 'N/A', OK: 'OK', UNBUILT: 'UNBUILT', CORRUPTED: 'CORRUPTED' })
export const LIFECYCLE_STATE = Object.freeze({ RUNNING: 'RUNNING', ENABLED: 'ENABLED', DISABLED: 'DISABLED', WORKSPACE: 'WORKSPACE' })
export const HEALTH_STATUS = Object.freeze({ HEALTHY: 'healthy', WARNING: 'warning', BROKEN: 'broken' })
export const PKG_PROBE_STATUS = Object.freeze({ OK: 'ok', MISSING: 'missing', CORRUPT: 'corrupt' })
export const HOST_PRESENCE = Object.freeze({ PRESENT: 'present', ABSENT: 'absent', UNKNOWN: 'unknown' })
export const SYMBOL_TEXT_PRESENCE = Object.freeze({ TEXT_PRESENT: 'text-present', TEXT_ABSENT: 'text-absent', UNKNOWN: 'unknown' })
// 接缝查询的指南侧四态：只有 LOADED 才配说「指南未提及」，其余三态都是没核查。
export const GUIDE_STATE = Object.freeze({ LOADED: 'loaded', EMPTY: 'empty', NO_ROOT: 'no-root', UNREADABLE: 'unreadable' })
export const CHECK_VERDICT = Object.freeze({ PASS: 'pass', FAIL: 'fail', SKIP: 'skip', UNKNOWN: 'unknown', WARN: 'warn' })
export const GHOST_HOST_VERDICT = Object.freeze({ OK: 'ok', STALE: 'stale', NO_RUNNING_HOST: 'no-running-host', UNKNOWN: 'unknown' })
export const ACTIVATION_VERDICT = Object.freeze({ OK: 'OK', WARN: 'WARN', ERROR: 'ERROR', NOT_APPLICABLE: 'N/A' })
export const LOG_DOCTOR_VERDICT = Object.freeze({ CLEAN: 'clean', WARNINGS: 'warnings', HOST_FAILURE: 'host-failure', UNKNOWN: 'unknown' })
export const CORRELATE_VERDICT = Object.freeze({
  HOST_LOG_UNKNOWN: 'host-log-unknown',
  HOST_LOG_CLEAN: 'host-log-clean',
  HOST_LOG_CLEAN_SCAN_UNKNOWN: 'host-log-clean-scan-unknown',
  HOST_LOG_STALE: 'host-log-stale',
  LOG_HIT_SCAN_CLEAN: 'log-hit-scan-clean',
  LOG_HIT_SCAN_HIT: 'log-hit-scan-hit',
})
export const VERSION_VERDICT = Object.freeze({
  UPGRADE_AVAILABLE: 'upgrade-available',
  UP_TO_DATE_ON_CHANNEL: 'up-to-date-on-channel',
  AHEAD_OF_UPSTREAM: 'ahead-of-upstream',
  UNKNOWN_LOCAL: 'unknown-local',
})

export const ALL_VERDICTS = Object.freeze([
  ...new Set([GHOST_HOST_VERDICT, ACTIVATION_VERDICT, LOG_DOCTOR_VERDICT, CORRELATE_VERDICT, VERSION_VERDICT].flatMap(Object.values)),
])

export const ALL_STATUSES = Object.freeze([
  ...new Set([
    STAGE_STATUS, TYPECHECK_STATUS, SMOKE_STATUS, REAL_SMOKE_STATUS, BUILD_STATUS,
    LIFECYCLE_STATE, HEALTH_STATUS, PKG_PROBE_STATUS, HOST_PRESENCE, CHECK_VERDICT, SYMBOL_TEXT_PRESENCE, GUIDE_STATE,
  ].flatMap(Object.values)),
])

export const isFailureStatus = (s) => s === STAGE_STATUS.ERROR || s === TYPECHECK_STATUS.FAIL || s === SMOKE_STATUS.FAIL || s === SMOKE_STATUS.ERROR

export function phasesOf(record) {
  const d = record.phases
  if (d && typeof d === 'object') {
    return { scan: d.scan ?? null, smoke: d.smoke ?? null, typecheck: d.typecheck ?? null, realSmoke: d.realSmoke ?? null }
  }
  return {
    scan: record.scan?.error ? STAGE_STATUS.ERROR : record.scan?.skipped ? STAGE_STATUS.SKIPPED : record.scan ? STAGE_STATUS.OK : null,
    smoke: record.smoke == null ? null : record.smoke.skipped ? STAGE_STATUS.SKIPPED : record.smoke.success ? SMOKE_STATUS.OK : SMOKE_STATUS.FAIL,
    typecheck: record.typecheck == null ? null : record.typecheck.status ?? (record.typecheck.skipped ? TYPECHECK_STATUS.SKIPPED : null),
    realSmoke: record.realSmoke == null ? null : record.realSmoke.skipped ? REAL_SMOKE_STATUS.SKIPPED : (record.realSmoke.status ?? null),
  }
}

export function summaryOf(record) {
  return {
    findings: record.scan?.findingCount ?? record.findings ?? null,
    criticalOrHigh: record.scan?.criticalOrHigh ?? record.criticalOrHigh ?? null,
    auditScore: record.audit?.overallScore ?? record.auditScore ?? null,
    smoke: record.smoke?.success ?? (record.phases?.smoke === SMOKE_STATUS.OK ? true : null),
    typecheck: record.typecheck?.status ?? null,
  }
}

export function projectSmokeReport(smokeResult, stageSmoke) {
  if (smokeResult) {
    return smokeResult.success
      ? { success: true, durationMs: smokeResult.durationMs, importMs: smokeResult.importMs ?? null, applyMs: smokeResult.applyMs ?? null, registeredToolsCount: smokeResult.registeredToolsCount, mockFallbacks: smokeResult.mockFallbacks }
      : { status: SMOKE_STATUS.ERROR, success: false, stage: smokeResult.stage || 'runtime_execution', error: smokeResult.error, undeclaredInjectAccess: smokeResult.undeclaredInjectAccess, skipped: false }
  }
  if (stageSmoke?.status === SMOKE_STATUS.ERROR) {
    return { status: SMOKE_STATUS.ERROR, success: false, stage: stageSmoke.stage || 'runtime_execution', error: stageSmoke.error, skipped: false }
  }
  return { skipped: true }
}
