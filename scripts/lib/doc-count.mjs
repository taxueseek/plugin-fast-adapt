// lib/doc-count.mjs —— 自检断言数在文档中的单一模式表与同步函数。
import fs from 'node:fs'
import path from 'node:path'

export const ASSERTION_COUNT_DOCS = Object.freeze(['SKILL.md', 'README.md', 'README.zh-CN.md', 'README.ja.md'])
export const ASSERTION_COUNT_PATTERNS = Object.freeze([
  /(\d+)\s*项断言/g, /(\d+)\s*项自检/g, /(\d+)\s*個のアサーション/g,
  /(\d+)\s*(?:built-in checks|offline assertions|assertions)/g, /self--test-(\d+)/g,
])
const SELF_TEST_WORDS = /断言|自检|assert|self--test|アサーション|セルフテスト|built-in checks/g
const lineOf = (text, idx) => text.slice(0, idx).split('\n').length

export function staleAssertionCounts(text, count) {
  const stale = [], managed = []
  for (const re of ASSERTION_COUNT_PATTERNS) {
    for (const m of text.matchAll(re)) {
      managed.push([m.index, m.index + m[0].length])
      if (Number(m[1]) !== count) stale.push({ line: lineOf(text, m.index), found: Number(m[1]), text: m[0] })
    }
  }
  for (const w of text.matchAll(SELF_TEST_WORDS)) {
    const from = Math.max(0, w.index - 16)
    const win = text.slice(from, w.index + w[0].length + 16)
    for (const n of win.matchAll(/\d{3,4}/g)) {
      const at = from + n.index
      if (!managed.some(([s, e]) => at >= s && at < e) && Number(n[0]) !== count) {
        stale.push({ line: lineOf(text, at), found: null, text: win.replace(/\n/g, ' ') })
      }
    }
  }
  const seen = new Set()
  return stale.filter((s) => { const k = `${s.line}:${s.found}:${s.text}`; return seen.has(k) ? false : (seen.add(k), true) })
}

export function applyAssertionCount(text, count) {
  let changed = 0
  const out = text.replace(new RegExp(ASSERTION_COUNT_PATTERNS.map((r) => `(${r.source})`).join('|'), 'g'), (match, ...groups) => {
    const found = groups.find((g) => typeof g === 'string' && /^\d+$/.test(g))
    if (Number(found) === count) return match
    changed++
    return match.replace(found, String(count))
  })
  return { text: out, changed }
}

export function syncAssertionCountDocs(root, count, { write = true } = {}) {
  return ASSERTION_COUNT_DOCS.map((doc) => {
    const file = path.join(root, doc)
    const { text, changed } = applyAssertionCount(fs.readFileSync(file, 'utf8'), count)
    if (write && changed) fs.writeFileSync(file, text)
    return { doc, changed }
  })
}
