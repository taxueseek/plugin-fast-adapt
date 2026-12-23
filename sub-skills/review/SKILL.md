---
name: dsh-plugin-review
description: DSH 插件代码审查与防御性架构审核车道。基于 Git 范围或工作区源码，检查 Cordis 生命周期泄漏、未逆向注销、单例状态漂移、已废弃模板变量（如 {{cwd}}）、Vendored Peer 依赖污染、准入账本覆盖，按 P0/P1/P2/P3 输出精炼结构化报告；提供子 Agent 隔离委派协议（Sub-agent Dispatch Pattern），在后台沙箱运行紧凑分析并回传精炼结果，防止主会话上下文污染。触发词：代码审查、代码审核、code review、插件体检、防御性审查、生命周期检查、单例泄漏、Peer污染、子Agent审查、紧凑报告。
---

# 代码审查与防御性架构车道

以下命令均在工具根目录执行（含 `scripts/` 的真实路径；亦可用 `node <工具根>/scripts/<脚本>.mjs` 免 cd 执行）。

## 极速审查与子 Agent 隔离协议

```sh
node scripts/plugin-audit.mjs <插件目录> --compact   # 会话内极速五维体检
node scripts/run.mjs <插件目录> --compact            # 子 Agent 全链路紧凑报告
node scripts/standards-scan.mjs <插件目录> --rules   # 查看机械可判常设规则与边界
node scripts/codemod.mjs <插件目录> [--apply]        # 确定性违规自动修补（先备份）
```

**子 Agent 回传协议**：在只读子 Agent 中跑 `run.mjs --compact`，严禁粘贴全量日志，仅回传三段（<20 行）：① 通过性总账（宿主版本、窗口、五维分、冒烟/typecheck）；② `P0`/`P1` 阻断项（文件 + 标题 + 根因）；③ 具体修复动作。

## 严重度分级

| 级别 | 定义 | 典型项 |
| --- | --- | --- |
| **P0** | 阻断启动/类型分裂 | 强 import 废弃包、`{{cwd}}`、核心 Peer 进 `dependencies`、入口四件套混用 `export default` |
| **P1** | 资源泄漏/静默失效 | 未注销 `process.on`/`setInterval`、Waterfall 漏 `next()`、`llm.stream` 消息缺 `source` 或错读 `.delta`、热路径同步 I/O |
| **P2** | 架构异味/预算风险 | 顶层可变单例、无上限读文件、Schema 过大、多余值导出 |
| **P3** | 声明性提示 | `import type` 风险、peer semver 提示、路径约定漂移 |

## 自动化与人工边界

- **已自动化（10 条常设规则 + 3 条客户端首帧规则）**：
  - 常设规则（`standards` 维，真源在 `scripts/lib/standards.mjs`，LOW 扣分封顶 20 分）：`top-level-await`、`loader-entry-shape`、`shared-state-no-owner`、`cross-package-relative-import`、`lifecycle-unpaired-resource`、`vendor-rescope-unscoped`、`waterfall-missing-next`、`llm-message-missing-source`、`llm-stream-chunk-field`。
  - 客户端首帧规则（`performance` 维，真源在 `scripts/plugin-audit.mjs`）：`client-boot-missing-immediately`、`client-boot-blocking-ui-inject`、`client-boot-blocking-rpc-inject`（另含 eager 重型导入检查）。
- **人工核对**：`dispose` 是否彻底停稳、回调异常隔离、slot 稳定组件引用、空值与缺失区分、注册表查重、原子环境变量组净化与链接安全删除（详见上游 `docs/defensive-patterns/`）。
