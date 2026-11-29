// lib/doc-count.mjs —— 自检断言数在文档里的全部落点（唯一一张模式表）。
//
// 为什么需要它：断言数写在 SKILL.md 与三份 README 里，共 13 处（正文、表格、
// npm test 注释、徽章 URL）。每加一个测试就要手工同步 13 处，漏一处文档门禁就红。
// 旧门禁自己另有一份模式（只认「N 项断言 / N 项自检 / N assertions / N 個のアサーション」），
// 徽章与英文简介里的「N built-in checks」不在其中——2026-11-29 rebase 后简介写着 313，
// 门禁是绿的，靠人眼才发现。两份模式各管一摊，就是第二类「同一事实记在两处」。
//
// 现在：模式表只有这一份。sync-doc-count.mjs 用它把数字写进文档，文档门禁用同一张表
// 核对文档与自检一致。加一种新的写法只改这里，同步与门禁同时生效。

import fs from 'node:fs'
import path from 'node:path'

/** 写了断言数的文档（相对工具根）。历史归档里的旧数字是当时的事实，不在此列。 */
export const ASSERTION_COUNT_DOCS = Object.freeze(['SKILL.md', 'README.md', 'README.zh-CN.md', 'README.ja.md'])

/**
 * 断言数的全部写法。捕获组 1 必须是数字本身，同步时只替换这一个组。
 * 顺序无关，各写法互不重叠。
 */
export const ASSERTION_COUNT_PATTERNS = Object.freeze([
  /(\d+)\s*项断言/g,
  /(\d+)\s*项自检/g,
  /(\d+)\s*個のアサーション/g,
  /(\d+)\s*(?:built-in checks|offline assertions|assertions)/g,
  /self--test-(\d+)/g, // shields.io 徽章 URL（英文与日文 README）
])

/**
 * 「疑似在说断言数、却不在模式表里」的兜底：这些词附近出现的 3–4 位数字。
 * 模式表只能管已知的写法；有人新写一句「321 tests」时，靠这张词表把它揪出来。
 */
const SELF_TEST_WORDS = /断言|自检|assert|self--test|アサーション|セルフテスト|built-in checks/g

/**
 * 找出一份文档里与给定断言数不一致的落点。
 * @param {string} text 文档全文
 * @param {number} count 自检断言数
 * @returns {{ line: number, found: number|null, text: string }[]} line 从 1 起；found 为 null 表示这句不在模式表里
 */
export function staleAssertionCounts(text, count) {
  const stale = []
  // 模式表已经管到的字符区间：兜底不再重复报这些数字（同一个数报两种错会误导人）
  const managed = []
  for (const re of ASSERTION_COUNT_PATTERNS) {
    for (const m of text.matchAll(re)) {
      managed.push([m.index, m.index + m[0].length])
      if (Number(m[1]) !== count) {
        stale.push({ line: lineOf(text, m.index), found: Number(m[1]), text: m[0] })
      }
    }
  }
  // 兜底：模式表没覆盖到的写法。逐词取前后 16 字符的窗口，窗口里出现不等于 count 的数字即报。
  for (const w of text.matchAll(SELF_TEST_WORDS)) {
    const from = Math.max(0, w.index - 16)
    const window = text.slice(from, w.index + w[0].length + 16)
    for (const n of window.matchAll(/\d{3,4}/g)) {
      const at = from + n.index
      if (managed.some(([s, e]) => at >= s && at < e)) continue
      if (Number(n[0]) !== count) stale.push({ line: lineOf(text, at), found: null, text: window.replace(/\n/g, ' ') })
    }
  }
  return dedupe(stale)
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

function dedupe(stale) {
  const seen = new Set()
  return stale.filter((s) => {
    const key = `${s.line}:${s.found}:${s.text}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 把一份文档里的断言数全部改成 count。
 * @returns {{ text: string, changed: number }} 改了几处
 */
export function applyAssertionCount(text, count) {
  let changed = 0
  const out = text.replace(new RegExp(ASSERTION_COUNT_PATTERNS.map((re) => `(${re.source})`).join('|'), 'g'), (match, ...groups) => {
    // 每个分支被包了一层，命中的分支里有「整段」和「数字」两个分组；只认纯数字的那个
    const found = groups.find((g) => typeof g === 'string' && /^\d+$/.test(g))
    if (Number(found) === count) return match
    changed++
    return match.replace(found, String(count))
  })
  return { text: out, changed }
}

/**
 * 对工具根下所有文档执行同步。
 * @param {string} root 工具根目录
 * @param {number} count 自检断言数
 * @param {{ write?: boolean }} [opts] write=false 只算不落盘
 * @returns {{ doc: string, changed: number }[]}
 */
export function syncAssertionCountDocs(root, count, { write = true } = {}) {
  return ASSERTION_COUNT_DOCS.map((doc) => {
    const file = path.join(root, doc)
    const before = fs.readFileSync(file, 'utf8')
    const { text, changed } = applyAssertionCount(before, count)
    if (write && changed) fs.writeFileSync(file, text)
    return { doc, changed }
  })
}
