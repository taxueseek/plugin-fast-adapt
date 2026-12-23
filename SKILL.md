---
name: plugin-fast-adapt
description: DSH 插件升级适配与代码审查主入口。查 DeepSeek 官方最新版本与升级指南，扫描插件破坏性变更；支持四条车道（适配升级/造插件/启动排障/代码审查与防御性架构审核）及 DSH 原生插件与子 Agent 隔离委派协议，输出 P0/P1 紧凑报告。触发词：适配 DSH 插件、升级插件、插件不兼容、dsh 升级后报错、代码审查、代码审核、code review、生命周期检查、单例泄漏、Peer污染、紧凑报告、批量巡检。
---

# plugin-fast-adapt

DSH 插件升级适配与防御性审核主入口。按意图只读对应一条车道，勿一次全读；脚本支持从任意目录直接 `node <技能根>/scripts/<脚本>.mjs`：

| 车道 | 触发场景 | 车道文档 |
| --- | --- | --- |
| 适配升级 | 宿主发新版、插件报错、查包/API 接缝、性能体检 | `sub-skills/adapt/SKILL.md` |
| 造插件 | 从零生成五形态插件、冒烟与出生证体检门 | `sub-skills/build/SKILL.md` |
| 环境与启动故障 | 插件装了没生效、客户端卡 loading、宿主起不来 | `sub-skills/diagnose/SKILL.md` |
| 代码审查与架构审核 | Cordis 生命周期、单例泄漏、Peer 污染、常设规则 | `sub-skills/review/SKILL.md` |

## 四类上游权威来源

| 来源 | 回答问题 | 出处 | 检测方式 |
| --- | --- | --- | --- |
| npm `dist-tags` | 本机版本位置与目标版本 | `@deepseek-ai/dsh` | `guide-sync` |
| `docs/upgrade-guide/` | 跨版本破坏性变更与迁移步骤 | 上游仓库 | `code-scan` |
| `docs/defensive-patterns/` | 不随版本变的常设硬要求 | 五篇防御规范 | 机械可判的 10 条 `standards-scan`（规则 id：top-level-await、loader-entry-shape、shared-state-no-owner、cross-package-relative-import、lifecycle-unpaired-resource、vendor-rescope-unscoped、waterfall-missing-next、llm-message-missing-source、llm-stream-chunk-field、cordis-event-options-boolean），其余人工 |
| `docs/persistence-changes/` | 落盘格式变更与旧数据兼容 | 上游仓库 | 人工核对 |

## 极速编排入口（推荐一步到位）

```sh
node scripts/run.mjs <插件目录> [--compact] [--check-upstream] [--target <版本>] [--from <版本>] [--profile <web|desktop>] [--fix [--apply]] [--no-clone] [--no-smoke] [--no-typecheck] [--real-smoke] [--run-tests] [--strict] [--force]
node scripts/fleet-sweep.mjs [--installed|--workspace] [--dedupe] [--pr-ready] [--json]
node scripts/run-log.mjs doctor          # 装了没生效/报错第一站：运行日志 × 宿主日志交叉核对
node scripts/types-diff.mjs --from <旧> --to <新> [--synth|--json]   # 宿主类型签名差分与虚拟指南合成
node scripts/seams.mjs <包名或符号>              # 指南 × 接缝表 × 宿主索引三源查询
node scripts/seams.mjs --diff <旧版本> <新版本>   # 两个版本的宿主符号索引差分（增删与命中面变化）
node scripts/sync-skill.mjs --dest <下游目录> [--check|--dry-run]
```

- **退出码**：`0` 干净；`2` 有 critical/high 命中、typecheck/单测/真冷启动失败，或 `--strict` 下扫描未覆盖到目标版本。
- **共享内核**：`run.mjs`、`fleet-sweep.mjs`、`write-gate.mjs` 与原生插件工具统一走 `scripts/lib/engine.mjs`；`run.mjs` 默认产出 `fixPlan`（dry-run），客户端插件（声明 `dsh.client`）自动附带 `cuaVerifyPlan`，`--fix --apply` 才先备份再落盘。
- **零等待缓存**：ASAR 头表、桌面宿主能力、宿主签名快照与三元版本账本（Plugin × Host × Skill）均自动缓存；内容指纹（递归路径 + mtime + size）失效，源码未变且三元版本一致时 `run.mjs` 毫秒级直通；指南解析本地快照优先，网络失败不阻断显式目标扫描。
- **宿主符号索引**：每个宿主版本一份（`host-index/v<版本>.s5.json.gz`），`seams.mjs` 查符号只读索引，命中给文件、行号与绝对路径（`abs`）证据；高频词（超 2000 文件）截断保留前 8 条并标 `c:1` 压减体量，常见查询走轻量 `rootStamp` 快速命中（`--verify-index` 强制全量重校），落盘时自动回收同版本旧 schema 索引。索引覆盖整个搜索范围，不再有「扫到 300 个文件就收工」的假阴性；软链包目录照常跟进；超 2MB 文件与读不到的目录、文件不进索引，数量在输出里披露。

## 原生插件形态

本仓自身可作为 DSH 插件挂载（`cordis.patch.yml`）：提供 `ctx.fastAdapt` 服务（`audit` / `doctor` / `smoke` / `fleet` / `heal` / `seams` / `gate`）与六个工具：`dsh_fast_adapt_audit`、`dsh_fast_adapt_doctor`、`dsh_fast_adapt_smoke`、`dsh_fast_adapt_batch`、`dsh_fast_adapt_seams`、`dsh_fast_adapt_gate`。批处理工具走共享内核（本地指南扫描、每插件独立激活探测、默认 `fixPlan`、客户端 CUA 验收单）。`Config.defaultTarget` 指定 audit / batch / seams 缺省目标宿主版本，`Config.autoHealDryRun`（默认 `true`）控制 `heal` 默认是否干跑。

## 核心纪律与安全边界

- **只读为主**：`env-doctor`、`code-scan`、`plugin-audit`、`seams`、`log-doctor` 完全不写文件；`run-log` 默认只读，只有 `sanitize --out <文件>` 写脱敏结果。
- **执行面边界**：`quick-smoke` 与 `write-gate` 会动态 `import` 插件入口，仅对可信目录运行。
- **自动修补先备份**：`codemod`、`fix-peer-deps`、`fleet-sweep --apply-compat` 三类机械修补默认 dry-run，`--apply` / `--apply-compat` 落盘前统一备份至 `<插件目录>/.pfa-backup/<时间戳>/`；`env-heal --apply` 移入 `~/.dsh/.trash/<日期>/` 不删除。
- **按平台分派版本**：APP 插件以 `app.asar` 捆绑宿主版本与包面为准，Web/核心以 npm 宿主为准；运行时能力从宿主包面探测，不按版本阈值猜测。
- **零命中看覆盖度**：先核 `scan.coverage.complete`；未覆盖目标版本或未经过 `--real-smoke` 真冷启动的结论须标注边界。
- **日志外发必脱敏**：运行日志仅落本机 `~/.local/state/dsh-plugin-fast-adapt/runs/`，外发或提 PR 前走 `run-log.mjs sanitize --pr-draft` 过基线守卫。
- **缓存根可注入**：`DSH_PFA_CACHE_DIR` > `DSH_CACHE_DIR` > `XDG_CACHE_HOME` > `~/.cache`；危险子进程与删链接统一走 `scripts/lib/proc-env.mjs`。

## 按需参考与自检

参考文档：`references/user-guide.md`、`references/legacy-migration-sop.md`、`references/heuristics.md`、`references/incident-ledger.md`、`references/ci-snippet.md`。

```sh
npm test              # 466 项断言（零网络、零外部依赖）
npm run docs:sync     # 同步断言数到文档
```

## 脚本清单

| 脚本 | 职责 |
| --- | --- |
| `run.mjs` | 一键编排全流程（进程内冒烟 + 账本直通 + 运行日志） |
| `fleet-sweep.mjs` | 集群批量巡检与治理看板，支持 `--dedupe` / `--apply-compat` / `--pr-ready` |
| `run-log.mjs` | 运行日志 list/show/sanitize（含 `--pr-draft`）/doctor 交叉核对 |
| `env-doctor.mjs` | 探测宿主版本、APP 错配、覆盖层、共享农场、幽灵宿主、tsconfig 假绿与双半就绪度 |
| `env-heal.mjs` | 覆盖层旧包自愈（默认 dry-run） |
| `guide-sync.mjs` | 定目标版本 + 获取官方升级指南（默认分支快照优先，tag 离线兜底） |
| `code-scan.mjs` | 词法级破坏性变更扫描，支持并入 `types-diff` 合成指南计 doc-gap |
| `standards-scan.mjs` | 10 条上游常设规则检出，`--rules` 输出规则表 |
| `codemod.mjs` | 确定性代码与包面修补（默认 dry-run，`--apply` 先备份后落盘） |
| `types-diff.mjs` | 宿主 `.d.ts` 与导出面差分及虚拟指南合成 |
| `fix-peer-deps.mjs` | 批量将宿主核心包从 dependencies 挪入 peerDependencies（默认 dry-run） |
| `seams.mjs` | 包名与 API 符号的指南 × 接缝表 × 宿主索引三源查询，`--diff` 给两个版本的符号差分 |
| `quick-smoke.mjs` | 纯内存 Cordis 冒烟，按真契约拦截未声明 inject |
| `plugin-audit.mjs` | 五维架构体检（性能/弹性/预算/生命周期/常设规则）与 peer/compat 建议 |
| `log-doctor.mjs` | 解析 `~/.dsh/logs/` 宿主日志与桌面 APP 崩溃报告 |
| `scaffold.mjs` | 五形态插件脚手架，生成即验证 |
| `write-gate.mjs` | 创作体检门：硬门禁六条（entry/smoke/critical/manifest/naming/secrets）自动判，软指标透传 |
| `sync-skill.mjs` | 技能面同步与漂移检查 |
| `sync-doc-count.mjs` | 自检断言数唯一写入口（`npm run docs:sync`） |
| `release-check.mjs` | 发布前只读预检（版本一致/pack/tag/npm/自检/工作区） |
| `cli.mjs` | npm bin 入口（`npx plugin-fast-adapt doctor\|fleet\|check\|audit\|seams\|gate\|fix\|heal\|logs\|new\|types`，进程内直调） |
| `self-test.mjs` | 自检主入口 |
| `scripts/lib/` | 共享编排内核（`engine.mjs`）、递归内容指纹（`fingerprint.mjs`）、词法扫描、指南解析、类型差分、常设规则、运行日志、客户端半、宿主探测、ASAR 缓存、PR 守卫、备份与状态词表 |
