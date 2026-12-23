---
name: dsh-plugin-diagnose
description: DSH 插件装了没生效、客户端卡 loading、宿主起不来的排障车道。log-doctor 解析 ~/.dsh/logs 的 startup 日志（StartupError、端口占用、未声明 inject、客户端入口死链）给根因与下一步动作；env-doctor 巡检 profiles 覆盖层旧包残留、共享 node_modules 农场悬空软链、两层 patch、宿主半与客户端半双面启用就绪度；env-heal 清理覆盖层默认 dry-run。触发词：插件装了没生效、插件不激活、客户端卡 loading、entry did not activate、web boot 失败、注入死链、宿主启动失败、StartupError、EADDRINUSE、日志诊断、覆盖层旧包、悬空软链、共享农场、环境体检、Silent Pending。
---

# 环境与启动故障车道

以下命令均在工具根目录执行（含 `scripts/` 的真实路径；亦可用 `node <工具根>/scripts/<脚本>.mjs` 免 cd 执行）。代码本身破坏性变更转 `../adapt/SKILL.md`。

## 三步定位与自愈

```sh
node scripts/log-doctor.mjs [--logs <目录>] [--limit 5] [--pattern '^startup-'] [--all-logs]   # 解析 ~/.dsh/logs 宿主日志（默认过滤插件自写日志）与 APP 崩溃报告
node scripts/run-log.mjs doctor [--all-history]                                                # 宿主日志 × 运行日志按插件去重交叉核对（默认过滤旧启动与旧宿主日志）
node scripts/env-doctor.mjs <插件目录> --brief                                                  # 巡检版本/覆盖层/共享农场/幽灵宿主/双半就绪（含 dsh.profile.bundles）
node scripts/env-heal.mjs [--apply] [--include-high]                                           # 覆盖层旧包移入 ~/.dsh/.trash/<日期>/（--include-high 含跨 minor 脱节包）
```

## 关键判据

- **log-doctor**：汇总 `failedPlugins`、`waitingForServices`、`inactiveEntries`、桌面 APP 崩溃报告（`~/Library/Logs/DeepSeek Harness/crash-*.log`）与根因信号（如 `port-in-use`、`undeclared-inject`、`resource-locked`、`package-subpath-not-exported`）。
- **env-doctor**：同时检查 `nodeRuntime`、`desktopApp`（`app.asar` 错配）、`ghostHost`（进程早于磁盘变更 >120s 判 `stale`）、`falseGreen`（`tsconfig` 断链 paths）、`overlayFindings`、`sharedFarmFindings`（`~/.dsh/profiles/node_modules` 悬空软链）及宿主半 + 客户端半（`dsh.client` 声明/产物/名册）就绪度；自动合并全局 `~/.dsh/cordis.patch.yml` 与 profile patch。
- **边界**：`env-doctor`/`log-doctor` 只读；`env-heal` 默认 dry-run 且移动不删除，清理后须重启宿主；日志外发前必脱敏。
