#!/usr/bin/env node
// types-diff.mjs —— 宿主 .d.ts 与导出面差分 CLI 入口。
import fs from 'node:fs'
import path from 'node:path'
import { extractPackageSignature, extractHostSignature, diffTypeSignatures, synthesizeGuidesFromDiff, writeSynthesizedGuides, saveCachedSignature, loadCachedSignature, fetchVersionSignatureFromNpm } from './lib/types-diff.mjs'
import { findGlobalDsh } from './env-doctor.mjs'
import { printJson } from './lib/scanner.mjs'
import { readPackageJson } from './lib/package-json.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

const USAGE = '用法: node scripts/types-diff.mjs --from <旧> --to <新> [--json] [--synth] | --current [--save] | --fetch <版本> [--force]'

function parseArgs(argv) {
  const out = { from: null, to: null, fetch: null, current: false, save: false, json: false, synth: false, force: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--from') out.from = argv[++i]
    else if (a === '--to') out.to = argv[++i]
    else if (a === '--fetch') out.fetch = argv[++i]
    else if (a === '--current') out.current = true
    else if (a === '--save') out.save = true
    else if (a === '--json') out.json = true
    else if (a === '--synth') out.synth = true
    else if (a === '--force') out.force = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (a.startsWith('--')) { process.stderr.write(`未知参数「${a}」\n${USAGE}\n`); process.exit(2) }
  }
  return out
}

function resolveSig(spec) {
  const abs = path.resolve(spec)
  if (fs.existsSync(abs)) {
    if (fs.existsSync(path.join(abs, 'node_modules'))) return extractHostSignature(abs)
    return { version: readPackageJson(abs)?.version || 'custom', packages: { [path.basename(abs)]: extractPackageSignature(abs) }, timestamp: Date.now() }
  }
  const cached = loadCachedSignature(spec)
  if (cached) return cached
  throw new Error(`找不到签名来源（既非本地路径，亦无缓存版本签名）: ${spec}`)
}

export async function runTypesDiffCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv)
  if (args.help) { process.stderr.write(`${USAGE}\n`); return 0 }
  if (args.fetch) {
    try {
      const res = await fetchVersionSignatureFromNpm(args.fetch, { force: args.force })
      if (args.json) printJson(res)
      else process.stdout.write(`已获取宿主 v${res.signature.version} 签名（${Object.keys(res.signature.packages).length} 个包，来源: ${res.source}）${res.savedFile ? ` → ${res.savedFile}` : ''}\n`)
      return 0
    } catch (err) { process.stderr.write(`拉取历史版本签名失败: ${err.message}\n`); return 2 }
  }
  if (args.current || (!args.from && !args.to)) {
    const host = findGlobalDsh()
    if (!host?.location) { process.stderr.write('未检测到本机已安装的 DSH 宿主。\n'); return 2 }
    const sig = extractHostSignature(host.location)
    const savedFile = args.save ? saveCachedSignature(sig.version, sig) : null
    if (args.json) printJson({ signature: sig, savedFile })
    else process.stdout.write(`已提取宿主 v${sig.version} 签名（${Object.keys(sig.packages).length} 个包）${savedFile ? ` → ${savedFile}` : ''}\n`)
    return 0
  }
  if (!args.from || !args.to) { process.stderr.write('差分模式必须同时指定 --from 与 --to。\n'); return 2 }
  let baseSig, targetSig
  try { baseSig = resolveSig(args.from); targetSig = resolveSig(args.to) }
  catch (err) { process.stderr.write(`签名提取失败: ${err.message}\n`); return 2 }
  const diff = diffTypeSignatures(baseSig, targetSig)
  const guides = args.synth ? synthesizeGuidesFromDiff(diff) : []
  const synthFile = guides.length ? writeSynthesizedGuides(diff.fromVersion, guides) : null
  if (args.json) printJson({ diff, guides, synthFile })
  else {
    process.stdout.write(`\n宿主类型差分: v${diff.fromVersion} → v${diff.toVersion}（${diff.changes.length} 处变更，P0: ${diff.breakingCount}）\n`)
    for (const ch of diff.changes) process.stdout.write(`  [${ch.priority}] ${ch.description}\n`)
    if (synthFile) process.stdout.write(`已合成 ${guides.length} 条虚拟指南 → ${synthFile}\n`)
  }
  return diff.breakingCount > 0 ? 1 : 0
}

if (isMainEntry(import.meta.url)) Promise.resolve(runTypesDiffCli()).then((code) => process.exit(code))
