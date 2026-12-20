#!/usr/bin/env node
// seams.mjs —— 接缝查询：包名或 API 符号在官方指南、结构化接缝表与本机宿主里的双源结论。
import fs from 'node:fs'
import path from 'node:path'
import { printJson, compareVersions, packageBase } from './lib/scanner.mjs'
import { SYMBOL_TEXT_PRESENCE, GUIDE_STATE } from './lib/run-states.mjs'
import { loadGuides, listGuideVersions, guideIndexUnreadable } from './lib/guide-parser.mjs'
import { pickMigrationSteps } from './code-scan.mjs'
import { syncGuides } from './guide-sync.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { packageOnHost, symbolSearchRoots } from './lib/host-scope.mjs'
import { cacheRoot } from './lib/cache-root.mjs'
import { ensureHostIndex, querySymbol, loadHostIndex, diffHostIndexes } from './lib/host-index.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

export function resolveGuideRoot({ explicit = null, hostVersion = null } = {}) {
  if (explicit) return { root: explicit, source: '--guide' }
  const cr = cacheRoot(), branchRoot = path.join(cr, 'harness-guides-branch', 'docs', 'upgrade-guide')
  if (fs.existsSync(branchRoot)) return { root: branchRoot, source: 'branch-snapshot' }
  if (hostVersion) { const c = syncGuides(hostVersion, { localClone: null }); if (c.root) return { root: c.root, source: 'host-cache' } }
  try {
    const vers = fs.readdirSync(cr).filter((n) => /^harness-dsh-v\d/.test(n)).map((n) => n.replace(/^harness-dsh-v/, '')).sort((a, b) => compareVersions(b, a))
    for (const v of vers) {
      const root = path.join(cr, `harness-dsh-v${v}`, 'docs', 'upgrade-guide')
      if (fs.existsSync(root)) return { root, source: 'cache-latest' }
    }
  } catch (err) {
    // 缓存根读不到与「本机没有缓存」是两回事：前者不能当后者报，否则结论会说「指南没提」。
    if (err?.code !== 'ENOENT') return { root: null, source: 'none', state: GUIDE_STATE.UNREADABLE, reason: String(err?.code || err?.message || err) }
  }
  return { root: null, source: 'none' }
}

const matchLevel = (a, q) => a === q || a.endsWith(`.${q}`) || q.endsWith(`.${a}`)

export function searchGuideEvidence(guides, query) {
  const out = []
  const mk = (g, kind, symbol, migKey) => ({ kind, symbol, version: g.version, topic: g.topic, file: g.guideFile ?? `${g.version}/${g.topic}/guide.md`, line: g.titleLine ?? null, title: g.title, migration: pickMigrationSteps(g, migKey) })
  for (const g of guides) {
    const pkg = g.anchors.packages.find((p) => p === query || p.startsWith(`${query}/`) || p.endsWith(`/${query}`))
    if (pkg) { out.push(mk(g, 'removed-package', pkg, pkg)); continue }
    if (g.anchors.introduced?.some((s) => s === query || s.endsWith(`.${query}`))) { out.push(mk(g, 'introduced-symbol', query, query)); continue }
    const mem = g.anchors.members.find((m) => matchLevel(m, query))
    if (mem) { out.push(mk(g, 'changed-member', mem, mem.split('.').pop())); continue }
    const code = g.anchors.codes.find((c) => c === query || (query.length >= 6 && c.includes(query)))
    if (code) out.push(mk(g, 'changed-constant', code, code))
  }
  return out.sort((a, b) => compareVersions(b.version, a.version))
}

/**
 * 宿主符号查询：查索引，不再边走边扫。
 * 旧实现扫到 300 个文件就收工，把「没扫到」报成「不存在」——2026-12-18 实测
 * defineTool 命中上百个文件却报 text-absent。索引构建失败时报 unknown，不报 absent。
 */
function checkSymbolOnHost(query, hostInfo, { persist = false, verifyIndex = false } = {}) {
  const roots = symbolSearchRoots(hostInfo)
  if (!roots.length) return { kind: 'symbol', status: SYMBOL_TEXT_PRESENCE.UNKNOWN, checkedWhere: null }
  let ensured
  try { ensured = ensureHostIndex({ roots, version: hostInfo.version, persist, verify: verifyIndex }) } catch (err) {
    return { kind: 'symbol', status: SYMBOL_TEXT_PRESENCE.UNKNOWN, checkedWhere: roots.join(', '), reason: `宿主符号索引不可用：${err.message}`, caveat: '索引没建成，宿主侧未取证——不能当「不存在」' }
  }
  const hit = querySymbol(ensured.index, query)
  return {
    kind: 'symbol', status: hit.status, filesScanned: hit.filesScanned, hitFiles: hit.hitFiles,
    evidence: hit.evidence, mode: hit.mode,
    ...(hit.unreadableDirs ? { unreadableDirs: hit.unreadableDirs } : {}),
    ...(hit.unreadableFiles ? { unreadableFiles: hit.unreadableFiles } : {}),
    index: { version: ensured.index.version, source: ensured.source, builtAt: ensured.index.builtAt, symbolCount: hit.symbolCount, skippedFiles: hit.skippedFiles },
    checkedWhere: roots.join(', '),
    caveat: `文本命中是弱证据；零命中只说明这 ${hit.filesScanned} 个文件里没有该标识符${hit.skippedFiles ? `，另有 ${hit.skippedFiles} 个超 2MB 文件不在索引里` : ''}${hit.unreadableDirs ? `，另有 ${hit.unreadableDirs} 个子目录读不到不在扫描范围内` : ''}${hit.unreadableFiles ? `，另有 ${hit.unreadableFiles} 个文件读不到不在索引里` : ''}`,
  }
}

export function findDocsRoot(guideRoot) {
  const hasSeams = (d) => fs.existsSync(path.join(d, 'capability-seams.zh.md')) || fs.existsSync(path.join(d, 'capability-seams.md'))
  if (guideRoot) {
    let cur = guideRoot
    for (let i = 0; i < 3; i++) { if (hasSeams(cur)) return cur; const p = path.dirname(cur); if (p === cur) break; cur = p }
  }
  try {
    const cr = cacheRoot()
    for (const n of fs.readdirSync(cr)) { const p = path.join(cr, n, 'docs'); if (hasSeams(p)) return p }
  } catch {}
  return null
}

const stripMdLink = (s) => s.replace(/\[`?([^`\]]+)`?\]\([^)]+\)/g, '$1').trim()

export function parseCapabilitySeamsTable(docText) {
  const out = []
  for (const line of docText.split('\n')) {
    if (!line.startsWith('|') || !line.includes('`ctx.')) continue
    const p = line.split('|').map((x) => x.trim())
    if (p.length < 8) continue
    const key = p[1].replace(/[`\s]/g, ''), own = stripMdLink(p[3]), prov = stripMdLink(p[4]), cons = stripMdLink(p[5])
    out.push({ key, shortKey: key.replace(/^ctx\./, ''), role: p[2].replace(/[`\s]/g, ''), owningPkg: own === '-' ? null : own, providers: prov === '-' ? [] : prov.split(',').map((s) => s.trim()), consumers: cons === '-' ? [] : cons.split(',').map((s) => s.trim()), description: p[7] || '' })
  }
  return out
}

export function parseEventMatrixTable(docText) {
  const out = []
  for (const line of docText.split('\n')) {
    if (!line.startsWith('|') || !line.includes('`')) continue
    const p = line.split('|').map((x) => x.trim())
    const mode = p[2]?.replace(/[`\s]/g, '')
    if (p.length >= 6 && ['emit', 'serial', 'waterfall', 'parallel'].includes(mode)) {
      out.push({ event: p[1].replace(/[`\s]/g, ''), mode, declaredIn: stripMdLink(p[3]), dispatchers: stripMdLink(p[4]), listeners: stripMdLink(p[5]) })
    }
  }
  return out
}

// 指南侧四态：读到指南 / 根可读但一份都没有 / 没有根 / 读不到。
// 只有第一态才配说「指南未提及」，其余三态说这句话就是把没读到当没有。
const GUIDE_UNAVAILABLE_TEXT = {
  [GUIDE_STATE.EMPTY]: '指南根可读但一份指南都没有',
  [GUIDE_STATE.NO_ROOT]: '本机没有指南根',
  [GUIDE_STATE.UNREADABLE]: '指南侧读不到',
}

function synthesize(query, ge, he, seam, ev, guide = { state: GUIDE_STATE.LOADED, error: null }) {
  if (seam) return { verdict: 'confirmed-seam', text: `上游 capability-seams 确认：${seam.key} 是「${seam.owningPkg || '宿主'}」拥有的 ${seam.role === 'core' ? '核心服务' : seam.role === 'seam' ? '可替换能力 Seam' : '独立服务'}${seam.providers.length ? `（实现包: ${seam.providers.join(', ')}）` : ''}。${seam.description ? `说明: ${seam.description}` : ''}` }
  if (ev) return { verdict: 'confirmed-event', text: `上游 event-producer-consumer 确认：事件「${ev.event}」模式为 ${ev.mode}${ev.mode === 'waterfall' ? '（责任链模式：监听器必须调 next() 透传）' : ''}。声明位置: ${ev.declaredIn}` }
  const kinds = new Set(ge.map((e) => e.kind))
  if (kinds.has('removed-package')) {
    if (he?.status === 'absent') return { verdict: 'agree-removed', text: `指南声称移除，宿主实测也没有——按指南迁移（${ge[0].file}）` }
    if (he?.status === 'present') return { verdict: 'disagree-host-present', text: '指南提及移除，但包仍在目标宿主里——装载不炸，核对指南原文语义' }
    return { verdict: 'guide-claim-unverified', text: '指南声称移除，宿主侧未能实测——按指南迁移或先装宿主核实' }
  }
  if (kinds.has('introduced-symbol')) return { verdict: 'introduced', text: `这是迁移目标（新写法），首见于 ${ge[0].version} 的指南——用它是已适配的标志` }
  if (kinds.has('changed-member') || kinds.has('changed-constant')) {
    return { verdict: 'guide-claim-member', text: `指南标为已变更成员/常量，${he?.status === SYMBOL_TEXT_PRESENCE.TEXT_PRESENT ? '宿主源码仍出现该词（弱证据）' : he?.status === SYMBOL_TEXT_PRESENCE.TEXT_ABSENT ? '宿主源码零命中' : '宿主侧未能实测'}` }
  }
  // 指南侧没读到时，宿主侧结论照给，但不能说「指南未提及」——那是没核查，不是核查后没记录。
  const unavailable = guide.state !== GUIDE_STATE.LOADED
  const tail = unavailable
    ? `${GUIDE_UNAVAILABLE_TEXT[guide.state] || '指南侧没取证'}${guide.error ? `（${guide.error}）` : ''}——这一路没核查，别把「指南没提」当结论；先跑 guide-sync --clone 或 --guide 指定指南根`
    : null
  if (he?.status === 'present') return unavailable
    ? { verdict: 'host-present-guide-unavailable', text: `宿主里有这个包；${tail}` }
    : { verdict: 'host-present-no-guide-record', text: '宿主里有这个包，指南走廊未提及——升级窗口扫一遍 code-scan 更稳' }
  if (he?.status === 'absent') return unavailable
    ? { verdict: 'host-absent-guide-unavailable', text: `宿主里没有这个包；${tail}` }
    : { verdict: 'host-absent-no-guide-record', text: '宿主里没有这个包，指南也未提及——本来就不存在，或名字拼写有误' }
  if (he?.status === SYMBOL_TEXT_PRESENCE.TEXT_PRESENT) return unavailable
    ? { verdict: 'text-present-guide-unavailable', text: `宿主源码有该词（弱证据）；${tail}` }
    : { verdict: 'text-present-no-guide-record', text: '宿主源码有该词（弱证据），指南未提及——未提及不代表 API 不存在' }
  if (he?.status === SYMBOL_TEXT_PRESENCE.TEXT_ABSENT) {
    const partial = [he.unreadableDirs ? `${he.unreadableDirs} 个子目录读不到` : '', he.unreadableFiles ? `${he.unreadableFiles} 个文件读不到` : ''].filter(Boolean)
    const scopeNote = partial.length ? `（已扫 ${he.filesScanned ?? 0} 个文件，另有 ${partial.join('、')}不在扫描范围内）` : `（${he.filesScanned ?? 0} 个文件全范围）`
    return unavailable
      ? { verdict: 'no-record-guide-unavailable', text: `宿主索引零命中${scopeNote}；${tail}` }
      : { verdict: 'no-record', text: `宿主索引零命中${scopeNote}，指南也未提及——零命中只说明这些文件里没有该标识符，不是「API 不存在」的证据` }
  }
  const guideSide = unavailable ? (GUIDE_UNAVAILABLE_TEXT[guide.state] || '指南侧没取证') : guide.unreadable?.length ? `指南侧部分没读到（${guide.unreadable.length} 份）` : '指南侧无记录'
  return { verdict: 'unknown', text: `双源都未能取证（${guideSide}，宿主侧也探不到）——先跑 guide-sync --clone 或 --guide 指定指南根` }
}

export function querySeams(query, { guideRoot = undefined, guideRootInfo = null, hostInfo = undefined, persistIndex = false, verifyIndex = false } = {}) {
  if (!query || typeof query !== 'string') throw new Error('需要查询词：包名或 API 符号')
  const root = guideRootInfo ? guideRootInfo.root : (guideRoot ?? null)
  const source = guideRootInfo?.source || (root ? 'explicit' : 'none')
  let loaded = [], guideState = guideRootInfo?.state || GUIDE_STATE.NO_ROOT, guideError = guideRootInfo?.reason || null
  let unreadableGuides = []
  if (root) {
    try {
      loaded = listGuideVersions(root).flatMap((v) => loadGuides(root, v))
      unreadableGuides = guideIndexUnreadable(root)
      guideState = loaded.length ? GUIDE_STATE.LOADED : GUIDE_STATE.EMPTY
      guideError = null
    } catch (err) { guideState = GUIDE_STATE.UNREADABLE; guideError = String(err?.message || err) }
  }
  const guideEvidence = searchGuideEvidence(loaded, query)
  const docsRoot = findDocsRoot(root)
  let seamHit = null, eventHit = null
  if (docsRoot) {
    const sp = ['capability-seams.zh.md', 'capability-seams.md'].map((f) => path.join(docsRoot, f)).find((f) => fs.existsSync(f))
    if (sp) try { seamHit = parseCapabilitySeamsTable(fs.readFileSync(sp, 'utf8')).find((s) => s.key === query || s.shortKey === query || s.key === `ctx.${query}`) || null } catch {}
    const ep = ['event-producer-consumer.zh.md', 'event-producer-consumer.md'].map((f) => path.join(docsRoot, f)).find((f) => fs.existsSync(f))
    if (ep) try { eventHit = parseEventMatrixTable(fs.readFileSync(ep, 'utf8')).find((e) => e.event === query) || null } catch {}
  }
  const isPkg = query.startsWith('@') || query.includes('/') || /^dsh-/.test(query) || guideEvidence.some((e) => e.kind === 'removed-package')
  const resolvedHost = hostInfo === undefined ? findGlobalDsh() : hostInfo
  const hostEvidence = !resolvedHost ? { kind: isPkg ? 'package' : 'symbol', status: SYMBOL_TEXT_PRESENCE.UNKNOWN, checkedWhere: null }
    : isPkg ? { kind: 'package', ...packageOnHost(packageBase(query.includes('/') ? query : /^dsh-/.test(query) ? `@deepseek-ai/${query}` : query), resolvedHost) }
    : checkSymbolOnHost(query, resolvedHost, { persist: persistIndex, verifyIndex })
  // 部分指南读不到时仍是 LOADED，但「未提及」的分量打折：清单随报告披露，结论文案点明没核查的那几份。
  const partialNote = unreadableGuides.length ? `指南侧另有 ${unreadableGuides.length} 份没读到（${unreadableGuides.map((u) => u.file).join('、')}），未提及只覆盖已读到的部分` : null
  const guide = { state: guideState, error: guideError, versions: loaded.length, ...(unreadableGuides.length ? { unreadable: unreadableGuides } : {}) }
  const conclusion = synthesize(query, guideEvidence, hostEvidence, seamHit, eventHit, guide)
  if (partialNote && !conclusion.text.includes('没读到')) conclusion.text = `${conclusion.text}；${partialNote}`
  return {
    query, guideRoot: root ? { root, source } : { root: null, source }, guide,
    guideEvidence, docsRoot, seamCatalogHit: seamHit, eventCatalogHit: eventHit,
    host: resolvedHost ? { version: resolvedHost.version, source: resolvedHost.source } : null,
    hostEvidence, conclusion,
  }
}

/** 取某个版本的索引：本机装的就是它就现建，否则只认缓存里留存的那份。 */
function resolveIndexFor(version, installedHost) {
  const norm = (v) => String(v || '').replace(/^v/, '')
  if (installedHost?.version && norm(installedHost.version) === norm(version)) {
    const roots = symbolSearchRoots(installedHost)
    if (!roots.length) return { index: null, reason: '本机宿主搜索根不存在' }
    try { return { index: ensureHostIndex({ roots, version: installedHost.version, persist: true }).index } } catch (err) { return { index: null, reason: `索引构建失败：${err.message}` } }
  }
  const cached = loadHostIndex(version)
  return cached ? { index: cached } : { index: null, reason: `本机没有 ${version} 的索引——索引按宿主版本留存，缺旧版时无法差分` }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/seams.mjs <包名或符号> [--guide <guide-root>] [--host <版本>] [--verify-index]\n      node scripts/seams.mjs --diff <旧版本> <新版本>   # 两个版本的宿主符号索引差分'
  const argv = process.argv.slice(2), flags = { query: null, guide: null, host: null, diffFrom: null, diffTo: null, verifyIndex: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { process.stderr.write(`${USAGE}\n`); process.exit(0) }
    else if (a === '--guide') flags.guide = argv[++i]
    else if (a === '--host') flags.host = argv[++i]
    else if (a === '--verify-index') flags.verifyIndex = true
    else if (a === '--diff') { flags.diffFrom = argv[++i]; flags.diffTo = argv[++i] }
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n${USAGE}\n`); process.exit(2) }
    else if (!flags.query) flags.query = a
    else { process.stderr.write(`查询词只要一个\n${USAGE}\n`); process.exit(2) }
  }
  const installedHost = findGlobalDsh()
  const normVer = (v) => String(v || '').replace(/^v/, '')
  if (flags.diffFrom || flags.diffTo) {
    if (!flags.diffFrom || !flags.diffTo) { process.stderr.write(`--diff 需要两个版本\n${USAGE}\n`); process.exit(2) }
    const a = resolveIndexFor(flags.diffFrom, installedHost), b = resolveIndexFor(flags.diffTo, installedHost)
    const blocker = !a.index ? a.reason : !b.index ? b.reason : null
    if (blocker) {
      printJson({ available: false, from: flags.diffFrom, to: flags.diffTo, reason: blocker })
      process.stderr.write(`\n差分不可用：${blocker}\n`)
      process.exit(2)
    }
    const diff = diffHostIndexes(a.index, b.index)
    printJson(diff)
    process.stderr.write(`\n差分 ${diff.from.version} → ${diff.to.version}：新增 ${diff.added.count}，消失 ${diff.removed.count}，命中文件数变化 ${diff.scopeChanged.count}\n`)
    process.exit(0)
  }
  if (!flags.query) { process.stderr.write(`${USAGE}\n`); process.exit(2) }
  const rootInfo = flags.guide ? { root: flags.guide, source: '--guide' } : resolveGuideRoot({ hostVersion: flags.host || installedHost?.version || null })
  // --host 只决定指南版本选择；宿主物理实测始终查本机（或 DSH_HOST_PATH 指向的宿主）。
  // 显式目标与本机版本不一致时如实披露边界，不让人误以为查的是目标宿主。
  const report = querySeams(flags.query, { guideRootInfo: rootInfo, hostInfo: installedHost, persistIndex: true, verifyIndex: flags.verifyIndex })
  report.guideRoot = { ...rootInfo, versions: report.guide.versions }
  if (flags.host) report.requestedHost = flags.host
  if (flags.host && installedHost?.version && normVer(flags.host) !== normVer(installedHost.version)) {
    report.hostCaveat = `--host ${flags.host} 仅用于指南版本选择；宿主实测按本机安装的 ${installedHost.version}（如需实测其他宿主，用 DSH_HOST_PATH 指向它）`
  }
  printJson(report)
  const guideNote = report.guide.state === GUIDE_STATE.LOADED ? '' : ` | 指南侧: ${report.guide.state}${report.guide.error ? `（${report.guide.error}）` : ''}`
  process.stderr.write(`\n接缝: ${flags.query} | 宿主: ${report.hostEvidence.status}${report.hostCaveat ? `（${report.hostCaveat}）` : ''}${guideNote} | 结论: ${report.conclusion.text}\n`)
}
