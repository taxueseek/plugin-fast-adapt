#!/usr/bin/env node
// seams.mjs —— 接缝查询：包名或 API 符号在官方指南、结构化接缝表与本机宿主里的双源结论。
import fs from 'node:fs'
import path from 'node:path'
import { printJson, compareVersions, packageBase } from './lib/scanner.mjs'
import { SYMBOL_TEXT_PRESENCE } from './lib/run-states.mjs'
import { loadGuides, listGuideVersions } from './lib/guide-parser.mjs'
import { pickMigrationSteps } from './code-scan.mjs'
import { syncGuides } from './guide-sync.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { packageOnHost, symbolSearchRoots } from './lib/host-scope.mjs'
import { cacheRoot } from './lib/cache-root.mjs'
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
  } catch {}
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

function checkSymbolOnHost(query, hostInfo) {
  const roots = symbolSearchRoots(hostInfo)
  if (!roots.length) return { kind: 'symbol', status: SYMBOL_TEXT_PRESENCE.UNKNOWN, checkedWhere: null }
  const re = new RegExp(`\\b${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`)
  let files = 0, hits = 0
  const walk = (dir, d) => {
    if (d > 4 || files > 300 || hits > 20) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (files > 300 || hits > 20) return
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== 'node_modules' && !e.name.startsWith('.')) walk(full, d + 1) }
      else if (/\.(js|mjs|cjs|json)$/.test(e.name)) {
        files++
        try { if (fs.statSync(full).size <= 2 * 1024 * 1024 && re.test(fs.readFileSync(full, 'utf8'))) hits++ } catch {}
      }
    }
  }
  for (const r of roots) walk(r, 0)
  return { kind: 'symbol', status: hits > 0 ? SYMBOL_TEXT_PRESENCE.TEXT_PRESENT : SYMBOL_TEXT_PRESENCE.TEXT_ABSENT, filesScanned: files, checkedWhere: roots.join(', '), caveat: '文本命中是弱证据' }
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

function synthesize(query, ge, he, seam, ev) {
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
  if (he?.status === 'present') return { verdict: 'host-present-no-guide-record', text: '宿主里有这个包，指南走廊未提及——升级窗口扫一遍 code-scan 更稳' }
  if (he?.status === 'absent') return { verdict: 'host-absent-no-guide-record', text: '宿主里没有这个包，指南也未提及——本来就不存在，或名字拼写有误' }
  if (he?.status === SYMBOL_TEXT_PRESENCE.TEXT_PRESENT) return { verdict: 'text-present-no-guide-record', text: '宿主源码有该词（弱证据），指南未提及——未提及不代表 API 不存在' }
  if (he?.status === SYMBOL_TEXT_PRESENCE.TEXT_ABSENT) return { verdict: 'no-record', text: '双源均无记录——指南未提及不是「API 不存在」的证据' }
  return { verdict: 'unknown', text: '双源都未能取证（无指南根且探不到宿主）——先跑 guide-sync --clone 或 --guide 指定指南根' }
}

export function querySeams(query, { guideRoot = undefined, hostInfo = undefined } = {}) {
  if (!query || typeof query !== 'string') throw new Error('需要查询词：包名或 API 符号')
  const loaded = guideRoot ? listGuideVersions(guideRoot).flatMap((v) => loadGuides(guideRoot, v)) : []
  const guideEvidence = searchGuideEvidence(loaded, query)
  const docsRoot = findDocsRoot(guideRoot)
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
    : checkSymbolOnHost(query, resolvedHost)
  return {
    query, guideRoot: guideRoot ? { root: guideRoot, source: 'explicit' } : { root: null, source: 'none' },
    guideEvidence, seamCatalogHit: seamHit, eventCatalogHit: eventHit,
    host: resolvedHost ? { version: resolvedHost.version, source: resolvedHost.source } : null,
    hostEvidence, conclusion: synthesize(query, guideEvidence, hostEvidence, seamHit, eventHit),
  }
}

if (isMainEntry(import.meta.url)) {
  const USAGE = '用法: node scripts/seams.mjs <包名或符号> [--guide <guide-root>] [--host <版本>]'
  const argv = process.argv.slice(2), flags = { query: null, guide: null, host: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { process.stderr.write(`${USAGE}\n`); process.exit(0) }
    else if (a === '--guide') flags.guide = argv[++i]
    else if (a === '--host') flags.host = argv[++i]
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n${USAGE}\n`); process.exit(2) }
    else if (!flags.query) flags.query = a
    else { process.stderr.write(`查询词只要一个\n${USAGE}\n`); process.exit(2) }
  }
  if (!flags.query) { process.stderr.write(`${USAGE}\n`); process.exit(2) }
  const installedHost = findGlobalDsh()
  const normVer = (v) => String(v || '').replace(/^v/, '')
  const rootInfo = flags.guide ? { root: flags.guide, source: '--guide' } : resolveGuideRoot({ hostVersion: flags.host || installedHost?.version || null })
  // --host 只决定指南版本选择；宿主物理实测始终查本机（或 DSH_HOST_PATH 指向的宿主）。
  // 显式目标与本机版本不一致时如实披露边界，不让人误以为查的是目标宿主。
  const report = querySeams(flags.query, { guideRoot: rootInfo.root, hostInfo: installedHost })
  report.guideRoot = { ...rootInfo, versions: rootInfo.root ? listGuideVersions(rootInfo.root).length : 0 }
  if (flags.host) report.requestedHost = flags.host
  if (flags.host && installedHost?.version && normVer(flags.host) !== normVer(installedHost.version)) {
    report.hostCaveat = `--host ${flags.host} 仅用于指南版本选择；宿主实测按本机安装的 ${installedHost.version}（如需实测其他宿主，用 DSH_HOST_PATH 指向它）`
  }
  printJson(report)
  process.stderr.write(`\n接缝: ${flags.query} | 宿主: ${report.hostEvidence.status}${report.hostCaveat ? `（${report.hostCaveat}）` : ''} | 结论: ${report.conclusion.text}\n`)
}
