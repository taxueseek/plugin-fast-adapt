// 夹具：`return /…/` 这种「关键字 + 正则」被当成除号，正则里的引号把后面的代码吞成字符串。
//
// 2026-11-29 复盘实录：regex-literal-masking（2026-11-09）修正则识别时，判据是
// 「前一个非空白字符属于运算符/括号/标点」，只覆盖了 `= /…/`、`( /…/` 一侧。
// `return /['"]/.test(s)` 的前一个字符是字母 n，仍被判成除号；正则里的 `"` 开启
// 字符串态，直到文件里下一个 `"` 才闭合——闭合之前的整段代码都被标成 STRING。
// 后果是真漏报：下面 process.on('exit') 是真实的生命周期泄漏，检测器读不到。
//
// 修法：判据从「前一个字符」升到「前一个词法单元」——前一个词是 return / typeof /
// case 这类「后面跟表达式」的关键字时，`/` 是正则起点；`obj.return / 2`（关键字在
// 属性位）仍是除号。关键字词表只在 scanner.mjs 存一份。
export const name = 'fixture'
export const inject = []

export function isBlank(s) {
  return /['"]/.test(s)
}

export function apply() {
  // 真实的 process.on，没有配对的 dispose / off —— 必须被检出（本夹具只断言这一条）
  process.on('exit', () => {})
}
