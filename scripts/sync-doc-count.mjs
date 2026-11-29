#!/usr/bin/env node
// sync-doc-count.mjs —— 把自检断言数同步进 SKILL.md 与三份 README。
//
// 为什么需要它：这个数字此前靠手工同步，写在四份文档共 13 处（正文、表格、
// npm test 注释、徽章 URL）。三份 README 各改过 76 次、SKILL.md 64 次，里头相当一部分
// 只是为了跟上断言数。断言数的来源只有一个——自检登记了多少条用例——所以它在该由
// 机器写的地方就不该由人写。
//
// 什么时候跑：加减测试用例之后、提交之前。不跑也不会漏——文档门禁用的是同一张
// 模式表（lib/doc-count.mjs），不一致就红，并在报错里点名本命令。
//
// 用法：
//   npm run docs:sync            # 等价于 node scripts/sync-doc-count.mjs
//
// 退出码：0 同步完成或本来就一致。

import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { syncAssertionCountDocs } from './lib/doc-count.mjs'
import { findUnknownFlag, usageError } from './lib/usage.mjs'
import { isMainEntry } from './lib/main-entry.mjs'

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = '用法: node scripts/sync-doc-count.mjs        # 把自检断言数写进 SKILL.md 与三份 README（无其他参数）'

if (isMainEntry(import.meta.url)) {
  const unknownFlag = findUnknownFlag(process.argv.slice(2), ['--help', '-h'])
  if (unknownFlag) usageError(USAGE, `未知参数「${unknownFlag}」`)
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`)
    process.exit(0)
  }

  // 断言数只认自检自己的登记结果：让 self-test 只登记不执行，问它要总数。
  // 不用正则去数 test( 调用——循环里登记的用例数不出来。
  const count = Number(execFileSync(process.execPath, [path.join(TOOL_ROOT, 'scripts', 'self-test.mjs'), '--count-only'], { encoding: 'utf8' }).trim())
  if (!Number.isInteger(count) || count <= 0) {
    process.stderr.write(`没拿到自检断言数（得到：${count}）——先确认 node scripts/self-test.mjs --count-only 能正常输出\n`)
    process.exit(1)
  }

  const results = syncAssertionCountDocs(TOOL_ROOT, count)
  const touched = results.filter((r) => r.changed > 0)
  for (const r of touched) process.stdout.write(`${r.doc}: ${r.changed} 处 → ${count}\n`)
  process.stdout.write(touched.length ? `已同步 ${touched.length} 份文档的断言数为 ${count}。\n` : `四份文档的断言数已是 ${count}，无需改动。\n`)
}
