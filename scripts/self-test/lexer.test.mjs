// lexer.test.mjs —— 词法层的判据门禁。
//
// 这一层是所有检测器的地基：掩码错一位，上面的 lifecycle / waterfall / member 锚点
// 全部跟着错。历史事故 regex-literal-masking（2026-11-09）与 regex-after-keyword
// （2026-11-29）是同一个根因的两次发作——「正则还是除号」只按前一个字符判。
// 这里钉住三件事：关键字后的正则、属性位的关键字仍是除号、关键字加括号不是调用。

import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { test } from './harness.mjs'
import { scanSource, splitSource, EXPRESSION_KEYWORDS, NON_CALL_KEYWORDS } from '../lib/scanner.mjs'

test('词法层：关键字后的正则不把后续代码吞成字符串（return / typeof / case）', () => {
  const src = [
    'function isBlank(s) {',
    "  return /['\"]/.test(s)",
    '}',
    "const t = typeof /['\"]/",
    'function kind(x) {',
    "  case 1: return /[\"']/",
    '}',
    "ctx.on('waterfall-a', handler)",
    'setInterval(tick, 1000)',
  ].join('\n')
  const r = scanSource(src)
  // 三处正则里的引号都不该开启字符串态：整份源码只有 ctx.on 的事件名这一个真字符串
  assert.deepStrictEqual(r.strings.map((s) => s.value), ['waterfall-a'], `关键字后的正则里不该析出字符串: ${JSON.stringify(r.strings)}`)
  // 正则之后的真实调用必须被抓到
  assert.ok(r.calls.some((c) => c.name === 'on' && c.line === 8), `ctx.on 应落在第 8 行: ${JSON.stringify(r.calls)}`)
  assert.ok(r.calls.some((c) => c.name === 'setInterval' && c.line === 9), `setInterval 应落在第 9 行: ${JSON.stringify(r.calls)}`)
})

test('词法层：关键字出现在属性位仍是除号（obj.return / "x" / 2）', () => {
  // 判据收窄的另一半：把「关键字后一律正则」写过头，这里会把 / "x" / 当成正则，
  // 字符串 "x" 就从 strings 里消失。两侧都钉住，判据写松写紧都会红。
  const r = scanSource('const q = obj.return / "x" / 2\nfoo(q)\n')
  const strings = r.strings.map((s) => s.value)
  // 判据收窄的另一半：把「关键字后一律正则」写过头，这里会把 / "x" / 当成正则，
  // 字符串 "x" 就从 strings 里消失。两侧都钉住，判据写松写紧都会红。
  assert.ok(strings.includes('x'), `属性位关键字后的 / 应是除号，"x" 应是字符串: ${JSON.stringify(r.strings)}`)
  assert.ok(r.calls.some((c) => c.name === 'foo'), '除号后的调用照常抓到')
  // 纯标识符后的 / 仍是除号（11-09 的原判据不能退化）
  const d = scanSource('const w = a / "y" / b\nbar(w)\n')
  assert.ok(d.strings.map((s) => s.value).includes('y'), `标识符后的 / 应是除号: ${JSON.stringify(d.strings)}`)
})

test('词法层：语句关键字加括号不是函数调用，词表只存在于 scanner 一份', () => {
  const r = scanSource('if (x) foo()\nfor (;;) bar()\nwhile (1) baz()\nswitch (x) qux()\ncatch (e) qix()\nreturn (quux())\n')
  const names = r.calls.map((c) => c.name)
  for (const kw of ['if', 'for', 'while', 'switch', 'catch', 'return']) {
    assert.ok(!names.includes(kw), `关键字 ${kw} 不该出现在 calls 里: ${JSON.stringify(names)}`)
  }
  for (const real of ['foo', 'bar', 'baz', 'qux', 'qix', 'quux']) {
    assert.ok(names.includes(real), `真实调用 ${real} 应被抓到: ${JSON.stringify(names)}`)
  }
  // 词表自洽：正则前关键字与「非调用关键字」有交集是正常的（return / typeof / case），
  // 但 standards.mjs 不得再自带一份会各自漂移的副本
  const standards = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'lib', 'standards.mjs'), 'utf8')
  assert.ok(standards.includes('NON_CALL_KEYWORDS') && !standards.includes('NON_CALL_PAREN_KEYWORDS'), 'standards.mjs 应从 scanner 取关键字词表')
  for (const kw of ['if', 'for', 'catch']) assert.ok(NON_CALL_KEYWORDS.has(kw), `词表缺 ${kw}`)
  for (const kw of ['return', 'typeof', 'case']) assert.ok(EXPRESSION_KEYWORDS.has(kw), `正则前关键字表缺 ${kw}`)
})

test('词法层：scanner 不在模块顶层静态依赖 Node 22.13 才有的类型剥离导出', () => {
  // 2026-11-29 实录：Agent 运行时自带 Node 20.x，`import { stripTypeScriptTypes }` 在
  // ESM 链接期就让整个模块加载失败，所有入口一起抛 SyntaxError——而类型剥离默认是关的。
  // 这条门禁盯的是「默认路径的真实下限」与 package.json#engines 一致。
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'lib', 'scanner.mjs'), 'utf8')
  assert.ok(
    !/import\s*\{[^}]*\bstripTypeScriptTypes\b[^}]*\}\s*from\s*['"]node:module['"]/.test(src),
    'scanner.mjs 不得静态导入 stripTypeScriptTypes（旧 Node 上整包加载失败）；用到时再取',
  )
  const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf8'))
  const floor = Number.parseInt(pkg.engines.node.match(/\d+/)[0], 10)
  assert.ok(floor <= 20, `engines 下限应是默认路径的真实下限（20.11），实际 ${pkg.engines.node}`)
})
