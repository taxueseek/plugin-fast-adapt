// 自检夹具纪律门禁：临时目录只能由骨架创建并登记。
//
// 2026-12-18 实测：骨架早先只给脚手架用例手工登记临时目录，其余 200 多个靠用例自己
// 记得删，跑一次自检在 os.tmpdir 净增 169 个目录，几百次跑下来积压 4565 个。修法回到
// 归属层（harness 统一登记 + 退出钩子），这里再加一道门禁：新写的分节文件一旦出现
// 裸 mkdtemp 或手写 finally 清理，直接红——同一类问题换个调用点长回来是本仓的老毛病，
// 账本里 2026-11-29 那一批三笔都是这个形状。

import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { test } from './harness.mjs'

const DIR = import.meta.dirname
const ENTRY = path.join(DIR, '..', 'self-test.mjs')
const SELF = 'harness-discipline.test.mjs'
const SECTIONS = fs.readdirSync(DIR).filter((n) => n.endsWith('.test.mjs') && n !== SELF)
const BARE_MKDIR = /mkdtempSync\s*\(/
const RM_LINE = /^fs\.rmSync\(.+recursive: true, force: true/

/** 只含 rmSync 的 finally 块行号：手工清理，骨架已经统一清。 */
function pureCleanupFinallyLines(src) {
  const lines = src.split('\n')
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*\} finally \{(.*)$/)
    if (!m) continue
    const rest = m[1].trim()
    const body = []
    if (rest.endsWith('}')) body.push(rest.slice(0, -1).trim())
    else for (let j = i + 1; j < lines.length && lines[j].trim() !== '}'; j++) body.push(lines[j].trim())
    if (body.length && body.every((b) => RM_LINE.test(b))) hits.push(i + 1)
  }
  return hits
}

test('自检夹具纪律：分节文件不许裸 mkdtemp，临时目录只能由骨架登记', () => {
  const offenders = []
  for (const name of SECTIONS) {
    const lines = fs.readFileSync(path.join(DIR, name), 'utf8').split('\n')
    lines.forEach((l, i) => { if (BARE_MKDIR.test(l)) offenders.push(`${name}:${i + 1}`) })
  }
  assert.deepStrictEqual(offenders, [], `分节文件出现裸 mkdtempSync（${offenders.join(', ')}）——临时目录走 harness 的 tmpDir / tmpPluginDir / writeTree，骨架统一登记并清理`)
})

test('自检夹具纪律：不许手写只含 rmSync 的 finally 清理块', () => {
  const offenders = []
  for (const name of [...SECTIONS, 'self-test.mjs']) {
    const file = name === 'self-test.mjs' ? ENTRY : path.join(DIR, name)
    for (const ln of pureCleanupFinallyLines(fs.readFileSync(file, 'utf8'))) offenders.push(`${name}:${ln}`)
  }
  assert.deepStrictEqual(offenders, [], `出现手写 finally 清理块（${offenders.join(', ')}）——骨架结束与进程退出时统一清，用例里不用再写`)
})
