---
name: dsh-plugin-build
description: 从零造一个可运行的 DSH 插件，或给刚写完的插件过体检门。scaffold 一条命令出五形态（tool/hook/service/config/llm-adapter）完整入口、cordis.patch.yml 挂载层、命名投影与 README，生成即验证（内存冒烟加真基类装载）；quick-smoke 秒验模块加载、apply 契约与工具注册，按真 Cordis 契约拦未声明 inject 的访问；write-gate 出出生证，硬门禁自动判、软指标透传待裁量。触发词：创建 DSH 插件、写 DSH 插件、插件脚手架、插件模板、从零做插件、五形态、命名投影、挂载层、插件出生证、write-gate、插件冒烟测试、装完不生效先验一遍。
---

# 造插件车道

以下命令均在工具根目录执行（含 `scripts/` 的真实路径；亦可用 `node <工具根>/scripts/<脚本>.mjs` 免 cd 执行）。

## 三步造完即验

```sh
node scripts/scaffold.mjs <namespace>/<name> --form tool|hook|service|config|llm-adapter [--out <目录>] [--harness <版本>] [--no-smoke]
node scripts/quick-smoke.mjs <插件目录>
node scripts/write-gate.mjs <插件目录> [--guide <guide-root>] [--skip-smoke] [--include-tests]
```

- **scaffold**：生成免构建纯 ESM 五件套（`package.json`、`lib/index.js`、`cordis.patch.yml`、`dsh-plugin.naming.json`、`README.md` + `.gitignore`），按 collision-resistant 规则全量推导命名，当场跑内存冒烟（tool/hook）与真宿主基类装载验证（五形态）；目标目录非空拒绝覆盖。
- **客户端契约（DSH `0.2.3-alpha.2+`）**：Web/Desktop 运行时为 React 19，`react`/`react-dom` 置入 `peerDependencies: "^19.3.1"` 并保持构建期 external；`ui-slots`/`ui-primitives`/`ui-dockkit` 推荐通过 `<包名>/client` 子路径引用。
- **quick-smoke**：纯内存 Mock Cordis 上下文，按真契约拦截未声明 `inject` 的宿主服务访问；`mockFallbacks` 越多可信度越低，真冷启动用 `run.mjs --real-smoke`。
- **write-gate**：硬门禁六条（`entry` / `smoke` / `code-scan-critical` / `manifest` / `naming` / `secrets`，fail 退出码 1）；新增三条为确定式静态门——清单合法性（`.claude-plugin/plugin.json` 缺席诚实跳过）、命名投影对账（静态注册工具名与 `dsh-plugin.naming.json` 双向差集）、明文密钥扫描（前缀形态与显式赋值，默认跳过测试与 `fixtures/` 目录，`--include-tests` 可含入，命中只报文件行号不回显原文）；其余五维评分、high/medium 命中与未挂载事实全部进 `discretion` 区由人工裁量。判据依据见 `references/heuristics.md` 第八节。
