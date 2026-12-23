---
name: dsh-plugin-adapt
description: plugin-fast-adapt 的升级适配车道。查 DeepSeek 官方最新版本，取该版本官方 upgrade-guide，扫描插件代码匹配破坏性变更锚点，报出踩了哪几条并给官方修法；seams 查包名或 API 符号在指南与本机宿主里的双源结论；改完秒验并做五维性能架构体检（含常设规则）；官方指南覆盖不到的老版本转七阶段迁移 SOP。宿主环境本身有问题（覆盖层残留、悬空软链、插件装了没生效）不走这里，转 dsh-plugin-diagnose。触发词：适配 DSH 插件、升级插件、插件不兼容、dsh 升级后报错、插件用了废弃 API、接缝查询、这个 API 还在不在、扫描窗口、破坏性变更、老版本 DSH 适配、历史走廊迁移、插件性能审计、peer 修补。
---

# 适配升级车道

以下命令均在工具根目录执行（含 `scripts/` 的真实路径；亦可用 `node <工具根>/scripts/<脚本>.mjs` 免 cd 执行）。环境异常先转 `../diagnose/SKILL.md`。

## 推荐一键编排（一步完成 8 阶段）

```sh
node scripts/run.mjs <插件目录> [--compact] [--target <版本>] [--from <版本>] [--profile <web|desktop>] [--check-upstream] [--fix [--apply]] [--real-smoke] [--run-tests] [--strict]
```

串联：环境探测 → 定版 → 分支指南快照 → 签名差分（doc-gap）→ 破坏性扫描 → 五维体检 → 默认 `fixPlan`（dry-run）→ 进程内冒烟 → typecheck → 写本地日志。客户端插件（`dsh.client`）自动附带 `cuaVerifyPlan`；`--fix --apply` 才先备份再落盘。三元版本一致且源码未改时毫秒级账本直通（`--force` 强制全量）。退出码：`0` 干净、`2` 有 critical/high 或构建/真冷启动失败（`--strict` 下覆盖不全亦退 `2`）。

## 默认第一步：先查接缝，不要先翻宿主源码

任何「这个包 / 这个 API 还在不在」「升到 X 会不会炸」的问题，先跑一次接缝查询再动手：

```sh
node scripts/seams.mjs <包名或符号> [--verify-index]   # 指南 × 接缝表 × 宿主索引三源结论（快速 rootStamp 命中，--verify-index 强制全量重校）
node scripts/seams.mjs --diff <旧版本> <新版本>        # 两个版本的符号增删与命中面变化
```

- 宿主侧查的是按版本留存的符号索引：命中给文件与行号证据（`hostEvidence.evidence`），每条带 `abs` 绝对路径可直接打开；`file` 是「搜索根序号/相对路径」的内部编码（如 `0/node_modules/…`），根序号对应 `checkedWhere` 列出的顺序。同时披露扫描规模（`filesScanned`）、超过大小上限的跳过数（`index.skippedFiles`），以及读不到的子目录数与文件数（`unreadableDirs`、`unreadableFiles`，有它们时零命中只说明已扫范围内没有）。换宿主版本重建一次，之后查询毫秒级。
- 结论直接看 `conclusion.text`，它已经把「指南怎么说」和「宿主实测到什么」合成一句，不要自己拼。
- 指南侧看 `guide.state`：只有 `loaded` 才配说「指南未提及」；`empty`（根可读但一份指南都没有）、`no-root`（本机没有指南根）、`unreadable`（读不到，`guide.error` 给原因）都是这一路没核查，结论会改口并给补法。
- `--diff` 缺任一版本的索引会如实报不可用并以退出码 2 结束（索引按宿主版本留存，本机没装过旧版就没有旧版索引），不要把「没报错」当成「没差异」。

三条别做：

- 别用 `grep` 宿主源码代替接缝查询：索引覆盖整个搜索范围，手工 grep 容易只扫到一部分就下结论。
- 别把 `text-absent` 读成「API 不存在」：零命中只说明这些文件里没有该标识符。
- 别在没跑 `--diff` 时断言两个版本的符号差异。

## 按需单步脚本

```sh
node scripts/env-doctor.mjs <插件目录> --brief                              # 查宿主版本/peer窗口/幽灵宿主/tsconfig假绿
node scripts/guide-sync.mjs <本机版本> [--target <终点> --clone | --check]   # 判官方通道位置/拉指南快照/盯哨(exit 1=有新版)
node scripts/code-scan.mjs <插件目录> <guide-root> [本机版本] [目标版本]     # 词法级扫描（package=critical/member=high/code=medium）
node scripts/seams.mjs <包名或符号> [--guide <guide-root>] [--host <版本>]   # 指南 × 接缝表 × 宿主实测双源结论（--host 只选指南版本，实测按本机宿主并披露边界）
node scripts/types-diff.mjs --from <旧> --to <新> [--synth] [--json]         # 宿主类型签名差分与虚拟指南合成（精准到包/子路径/符号）
node scripts/quick-smoke.mjs <插件目录>                                     # 纯内存秒验（通过≠宿主兼容）
node scripts/plugin-audit.mjs <插件目录> [--guide <root> <from> <to>] [--compact] [--peer-patch]
node scripts/standards-scan.mjs <插件目录> [--rules]                        # 10 条机械可判的常设规则（出处 docs/defensive-patterns/ 与 docs/upgrade-guide/）
node scripts/fix-peer-deps.mjs --installed [--apply]                        # 批量将宿主核心包移至 peerDependencies（先备份）
node scripts/run-log.mjs list|show|sanitize|doctor                          # 查看/脱敏(--pr-draft)/与宿主日志交叉核对
```

## 读结论要点

- **先看 `scan.coverage.complete`**：`false` 或 `guidesConsidered=0` 是未知而非干净；`guides.frozen` 表示来自冻结 tag 快照。
- **宿主实测优先**：`package` 命中若在目标宿主仍存在会降级为 `info`（子路径锚点按 `exports` 实测）；同名 `member` 命中须看 `evidence` 原文排除撞车。
- **缓存与失效**：指南解析本地快照优先（显式目标不查 npm，网络失败不阻断）；fleet/指南索引按递归内容指纹失效并在报告披露缓存命中与失效统计。
- **老版本插件（早于 v0.1.7-rc.2）**：`guidesConsidered=0` 时转 [老插件迁移 SOP](../../references/legacy-migration-sop.md)；冒烟边界见 [造插件车道](../build/SKILL.md)。
