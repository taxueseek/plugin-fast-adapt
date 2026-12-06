// lib/release-rules.mjs —— 发布预检纯判定规则。
import { CHECK_VERDICT } from './run-states.mjs'

export const PKG_NAME = 'plugin-fast-adapt'
export const REQUIRED_PACK = [
  'package.json', 'SKILL.md', 'README.md', 'README.zh-CN.md', 'README.ja.md', 'LICENSE',
  'sub-skills/adapt/SKILL.md', 'sub-skills/build/SKILL.md', 'sub-skills/diagnose/SKILL.md',
  'scripts/run.mjs', 'scripts/guide-sync.mjs', 'scripts/release-check.mjs',
  'scripts/lib/release-rules.mjs', 'scripts/lib/scanner.mjs',
]
export const FORBIDDEN_PACK = [/^node_modules\//, /^tmp\//, /^\.git\//, /^\.pfa-backup\//, /(^|\/)\.env(\.|$)/, /\.tgz$/]

export const tail = (text, max = 300) => { const s = String(text || '').trim(); return s.length > max ? `…${s.slice(-max)}` : s }

export function checkVersionSync(pkgVer, manifestVer) {
  if (!manifestVer) return { id: 'version', status: CHECK_VERDICT.FAIL, detail: '缺 .claude-plugin/plugin.json 或其中没有 version' }
  if (pkgVer !== manifestVer) return { id: 'version', status: CHECK_VERDICT.FAIL, detail: `package.json ${pkgVer} ≠ plugin.json ${manifestVer}` }
  return { id: 'version', status: CHECK_VERDICT.PASS, detail: `${pkgVer}（package.json 与 plugin.json 一致）` }
}

export function checkPackFiles(files) {
  const present = new Set(files)
  const missing = REQUIRED_PACK.filter((f) => !present.has(f))
  if (missing.length) return { id: 'pack', status: CHECK_VERDICT.FAIL, detail: `包内容缺 ${missing.join('、')}`, missing }
  const forbidden = files.filter((f) => FORBIDDEN_PACK.some((re) => re.test(f)))
  if (forbidden.length) return { id: 'pack', status: CHECK_VERDICT.FAIL, detail: `包内容夹带本机物 ${forbidden.slice(0, 5).join('、')}`, forbidden }
  return { id: 'pack', status: CHECK_VERDICT.PASS, detail: `${files.length} 个文件，技能面必需项齐` }
}

export function checkTag({ version, localTags = [], remoteTags = null, offline = false }) {
  const tag = `v${version}`
  if (localTags.includes(tag)) return { id: 'tag', status: CHECK_VERDICT.PASS, detail: `本地 ${tag} 存在` }
  if (offline) return { id: 'tag', status: CHECK_VERDICT.UNKNOWN, detail: `本地没有 ${tag}；--offline 未查远端` }
  if (remoteTags === null) return { id: 'tag', status: CHECK_VERDICT.UNKNOWN, detail: `本地没有 ${tag}，远端查询失败` }
  if (remoteTags.includes(tag)) return { id: 'tag', status: CHECK_VERDICT.PASS, detail: `远端 ${tag} 存在（本地未打）` }
  return { id: 'tag', status: CHECK_VERDICT.FAIL, detail: `本地与远端都没有 ${tag}` }
}

export function checkNpm({ version, published = null, latest = null, error = null, offline = false }) {
  if (offline) return { id: 'npm', status: CHECK_VERDICT.SKIP, detail: '--offline 跳过 npm 查询' }
  if (error) return { id: 'npm', status: CHECK_VERDICT.UNKNOWN, detail: `npm 查询失败：${tail(error, 160)}` }
  if (!published) return { id: 'npm', status: CHECK_VERDICT.FAIL, detail: `${PKG_NAME}@${version} 未发布${latest ? `；npm latest 仍是 ${latest}` : ''}` }
  return { id: 'npm', status: CHECK_VERDICT.PASS, detail: `已发布 ${published}${latest && latest !== version ? `；latest 仍是 ${latest}` : ''}` }
}

export function checkWorktree(porcelain) {
  const n = String(porcelain || '').split('\n').filter(Boolean).length
  return n === 0
    ? { id: 'worktree', status: CHECK_VERDICT.PASS, detail: '工作区干净' }
    : { id: 'worktree', status: CHECK_VERDICT.WARN, detail: `工作区有 ${n} 处未提交改动（发布前先提交）` }
}

export function summarize(checks) {
  const count = { pass: 0, fail: 0, skip: 0, unknown: 0, warn: 0 }
  for (const c of checks) count[c.status] = (count[c.status] || 0) + 1
  return { ...count, verdict: count.fail > 0 ? 'not-ready' : count.unknown > 0 ? 'undetermined' : 'ready' }
}
