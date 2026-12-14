// lib/usage.mjs —— 命令行「用法错误」的统一出口。
//
// 为什么需要它：未知参数的处理此前由每个入口脚本各写各的。2026-11-29 逐个入口
// 实测（传 --zz-unknown-flag）：fleet-sweep / plugin-audit / env-heal 把拼错的参数
// 静默吞掉照常干活；code-scan / standards-scan / fix-peer-deps 报了但退出码是 1；
// log-doctor / sync-skill / write-gate 直接抛堆栈。同一个错误五种表现。
//
// 约定：
//   - 用法错误必须在 stderr 说清「哪错了 + 用法」，且不能开始干活——静默吞掉比报错更坏。
//   - 退出码沿用各入口既有语义，不强拉齐：多数入口 2 = 用法错误；
//     run.mjs 的 2 已经被「有 critical/high 命中」占用（见 SKILL.md），它的用法错误保持 1。
//     需要不同退出码的入口传 code。
// 自检有一道门禁逐个入口脚本验证「未知参数必报错且不干活」
// （self-test/cli-contract.test.mjs），新加入口脚本自动纳入。

/**
 * 从参数里找出第一个不在白名单里的开关（`--xxx` 或 `-x`）；都认识返回 null。
 * 以 `-` 开头的词一律按开关看（与 POSIX 工具一致），所以短开关也要进白名单。
 */
export function findUnknownFlag(argv, knownFlags) {
  const known = new Set(knownFlags)
  return argv.find((a) => /^-[^-\s]|^--/.test(a) && !known.has(a)) ?? null
}

/**
 * 打印用法错误并退出。本函数不返回。
 * @param {string} usage 用法全文（多行）
 * @param {string|null} detail 具体哪里错了，例如「未知参数「--jsonn」」
 * @param {number} [code=2] 退出码
 */
export function usageError(usage, detail = null, code = 2) {
  process.stderr.write(`${detail ? `${detail}\n` : ''}${usage}\n`)
  process.exit(code)
}

/**
 * 声明式 CLI 参数解析：统一处理布尔开关、键值参数、位置参数、-h/--help 与未知开关报错。
 */
export function parseCliFlags(argv, { booleans = [], values = [], usage = '', exitCode = 2, formatUnknown = (a) => `未知参数「${a}」` } = {}) {
  const boolSet = new Set(booleans), valSet = new Set(values)
  const flags = {}, positional = []
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') { help = true; continue }
    if (!a.startsWith('-')) { positional.push(a); continue }
    const name = a.startsWith('--') ? a.slice(2) : a
    if (boolSet.has(name)) flags[name] = true
    else if (valSet.has(name)) flags[name] = argv[++i] ?? null
    else usageError(usage, formatUnknown(a), exitCode)
  }
  return { flags, positional, help }
}
