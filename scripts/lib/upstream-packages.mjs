// lib/upstream-packages.mjs —— 上游宿主包去留状态的唯一真源。
//
// 为什么需要它：同一批包的事实此前记在两处——env-doctor 的 RETIRED_PACKAGES
// （「上游已移除，不该再出现在覆盖层」）与 plugin-audit 的 RISKY_IMPORTS
// （「不该被普通插件强 import」）。两份有 3 个包重叠，靠人记得两边一起改。
// 上游再移除一个包时漏改一处，就是一类检查失明而另一类照报的静默失配。
//
// 一行一个包，只记事实；两类检查各自从这张表取自己要看的子集：
//   - removed = true：上游已移除。覆盖层里出现即残留（env-doctor），
//     源码强 import 即装载必炸（plugin-audit）。
//   - removed = false：上游仍在但非核心。只进 import 判据，不算覆盖层残留。

/** 上游包去留表。新增一个包只改这里。 */
const UPSTREAM_PACKAGES = Object.freeze([
  // 上游已移除。web 端有时以 overlay 显式补挂作兼容垫片（env-doctor 另判「有意保留」）
  { name: '@deepseek-ai/dsh-client-runtime', removed: true },
  { name: '@deepseek-ai/dsh-settings', removed: true },
  { name: '@deepseek-ai/dsh-report', removed: true },
  // v0.2.2-rc.5 移除（由 web-app 直接挂载各行）
  { name: '@deepseek-ai/dsh-personalized-recommendations', removed: true },
  // v0.2.3-alpha.2 移除/改名：tool-executor-* → tool-registry-*，tool-office → tool-document
  { name: '@deepseek-ai/dsh-tool-executor-native', removed: true },
  { name: '@deepseek-ai/dsh-tool-executor-ptc', removed: true },
  { name: '@deepseek-ai/dsh-tool-office', removed: true },
  // v0.3.0-alpha.1 移除：实验性撤回重做 bundle 及 ctx.rewind / rewind Remote
  { name: '@deepseek-ai/dsh-client-ui-rewind', removed: true },
  // v0.3.0-rc.1 退役：Computer use 转为内置插件开关 ui-cua.enabled
  { name: '@deepseek-ai/dsh-cua-bundle', removed: true },
  // v0.3.0-rc.4 废弃/移除：不再随宿主发布，改用 dsh-tool-registry-native 或 dsh-tool-registry-ptc
  { name: '@deepseek-ai/dsh-agent-tool-presentation', removed: true },
  // 上游保留，但属非核心包：普通插件强依赖它等于把宿主内部实现当契约
  { name: '@deepseek-ai/dsh-session-query', removed: false },
])

/** 表里全部包名。门禁用：这些包名不许在别处再以字符串字面量出现。 */
export const UPSTREAM_PACKAGE_NAMES = Object.freeze(UPSTREAM_PACKAGES.map((p) => p.name))

/** 上游已移除的包：不该再出现在任何 profile 的覆盖层里。 */
export const RETIRED_PACKAGES = new Set(UPSTREAM_PACKAGES.filter((p) => p.removed).map((p) => p.name))

/** 普通插件不该强 import 的宿主包（已移除的 + 非核心的）。 */
export const RISKY_IMPORTS = new Set(UPSTREAM_PACKAGES.map((p) => p.name))
