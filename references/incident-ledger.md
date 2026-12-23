# 事故账本（incident-ledger）

每行一条真实发生过的事故，与 `fixtures/` 下的夹具一一对应。**判据可执行、结论可追溯**：
每条事故都有最小复现切片，自检启动时全量回归；判据写松了或写紧了都会红。

## 回写纪律

修一次误报或漏报，三件一起做，缺一不可：

1. **写回判据**：`references/heuristics.md`（扫描降噪）或对应 `lib/*.mjs` 的注释（机器判据），说清「为什么这条判据是对的」。
2. **沉淀夹具**：`fixtures/<id>/input/` 放最小复现，`fixtures/<id>/expected.json` 写正确判定与 fingerprint。
3. **登记本表**：一行一条，带来源与夹具 id。

只做第 1 步不做第 2 步，下次换台机器重跑就没了；只做第 2 步不做第 3 步，夹具与判据会各自漂移。

## 登记

| id | 事故一句话 | 来源 | 夹具 |
| --- | --- | --- | --- |
| `shared-state-constant-table` | 泛化判据把模块级常量查表报成「共享状态无所有者」，实测 35 处命中全是常量表与编译产物 | 本机实测 2026-11-05 | `fixtures/shared-state-constant-table/` |
| `waterfall-far-next` | `next()` 写在监听器函数体第 3300 字符处，被 800 字符窗口报成断链 | 本机实测 2026-11-06 | `fixtures/waterfall-far-next/` |
| `waterfall-object-literal-body` | 箭头表达式体里收对象字面量的调用被当成块体，函数体外的 `next()` 被漏读 | 本机实测 2026-11-06（dsh-ops 假阳性） | `fixtures/waterfall-object-literal-body/` |
| `waterfall-real-break` | 真断链的对照面：收了 `next` 从不调用，必须报 | `docs/defensive-patterns/general.zh.md#waterfall-责任链流水线` | `fixtures/waterfall-real-break/` |
| `git-config-broken-group` | 宿主凭证擦除留下残缺 git 配置组，本工具所有 git 调用静默失败 | 本机实测 2026-11-05；上游 `packages/boot/plugin-manager/tests/git-environment.ts` | `fixtures/git-config-broken-group/` |
| `symlink-delete-no-follow` | 递归删缓存目录穿透软链删掉目标内容 | `docs/defensive-patterns/general.zh.md#用-unlink-删除链接形态的路径` | `fixtures/symlink-delete-no-follow/` |
| `scan-code-boundary` | 常量锚点 `ABORTED` 子串误伤 `FS_ABORTED` | 本机实测（v0.2.2 降噪复盘） | `fixtures/scan-code-boundary/` |
| `bom-silent-null` | `package.json` 带 UTF-8 BOM 读不出元信息，被吞成 null 继续跑 | 上游 issue #12322；本机实测 2026-11-05 | `fixtures/bom-silent-null/` |
| `regex-literal-masking` | 本工具自扫报出两处 lifecycle 误报，位置在自己的检测器源码里 | 本机实测 2026-11-09（fleet 场测） | `fixtures/regex-literal-masking/` |
| `typecheck-installed-copy` | 对已安装副本跑 typecheck，`tsc -p tsconfig.json` 报 TS18003/TS5058 被判成构建失败并给退出码 2；安装副本的 `files` 白名单不含 tsconfig，本机 47 个有目录条目里 44 个是这种形态 | 本机实测 2026-11-06（dsh-workbuddy-connect 8 次运行指向已安装副本，2 次 `typecheck=fail`） | `fixtures/typecheck-installed-copy/` |
| `fastpass-shape-projection` | 账本直通记录被 `run-log list` 显示成「命中=? 体检=? scan=?」、被 doctor 判成「代码侧未核查」，而记录里 `phases.scan` 明明是 `ok`；基线缺结论时 `null` 还会在直通链上自我复制 | 本机实测 2026-11-19 | `fixtures/fastpass-shape-projection/` |
| `subpath-not-exported` | 插件导入宿主包未在 `package.json#exports` 公开的子路径（如 `@deepseek-ai/dsh-subagent/internal`），包存在检查放过但启动必抛 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 本机实测 2026-11-21（`@linxin666/dsh-agents` 20 次报错） | `fixtures/subpath-not-exported/` |
| `client-route-import` | 浏览器客户端文件通过插件 HTTP 静态路由导入同源 ESM（如 `/argo/workbench-md.js`），被误报成绑死本机目录的绝对路径 import | 本机实测 2026-11-25（`@taxueseek/argo-dsh` 2 处 P1 误报） | `fixtures/client-route-import/` |
| `patch-yaml-js-context` | `cordis.patch.yml` 的 `#` 注释、`config:` 下环境变量与引号式 `disabled` `!!js` 表达式被当成禁止的动态元数据误报 P0 | 本机实测 2026-11-27（`dsh-connector-hub`、`dsh-agy-link`） | `fixtures/patch-yaml-js-context/` |
| `waterfall-delegated-next` | `iot.stream(options, next)` 把 `next` 作为调用实参委托给下游时，被 `waterfall-missing-next` 误报成未调用 `next()` 断链 | 本机实测 2026-11-27（`dsh-llm-verifier` P1 误报） | `fixtures/waterfall-delegated-next/` |
| `lifecycle-managed-and-cli` | Cordis 自动托管的 `ctx.on`、短流 `req.on` 与独立 `bin`/shebang CLI 脚本被误报成重载生命周期泄漏 | 本机实测 2026-11-27（`dsh-turn-guard`、`dsh-doubao-connect`、`dsh-agy-link`） | `fixtures/lifecycle-managed-and-cli/` |
| `peer-schemastery-rationale` | `@deepseek-ai/schemastery` 在 `dependencies` 中沿用过时的「类型断言失效」P0 文案，忽略 Cordis 4.1+ Standard Schema 校验 | 外部 PR 反馈 `Scorp1o117/dsh-soul-md#29`（2026-11-27 吸收） | `fixtures/peer-schemastery-rationale/` |
| `regex-after-keyword` | `return /['"]/.test(s)` 被当成除号，正则里的引号把后续代码吞成字符串，文件里真实的 `process.on('exit')` 泄漏没被 lifecycle-unpaired-resource 报出来（真漏报）。本机 1299 个真实源文件逐个对比两版掩码，命中 1 个：`dsh-ops/src/download-guard/detect.ts` | 本机复盘 2026-11-29（通读词法层，对照 `regex-literal-masking` 的修法发现只修了运算符一侧） | `fixtures/regex-after-keyword/` |
| `gate-manifest-invalid` | `.claude-plugin/plugin.json` 的 name 非 kebab 且缺 version 时旧出生证照常 pass，坏清单直到装机才暴露 | 方案 A 实测 2026-12-18（对照官方 plugin-dev validator 清单面） | `fixtures/gate-manifest-invalid/` |
| `gate-naming-drift` | 命名清单登记的工具名与入口静态注册名漂移时旧出生证照常 pass，装机后按登记名调用必然失败 | 方案 A 实测 2026-12-18 | `fixtures/gate-naming-drift/` |
| `gate-secret-literal` | 入口含 sk- 前缀明文密钥字面量时旧出生证照常 pass，密钥随插件分发外泄 | 方案 A 实测 2026-12-18 | `fixtures/gate-secret-literal/` |

## F4 场测结论（2026-11-09）

三条新规则（lifecycle-unpaired-resource / vendor-rescope-unscoped / waterfall-missing-next）在**本机 45 个真实插件、1278 个文件**上跑过一遍：

- **第三方插件零命中**——没有一条误报，判据收窄的三轮（见 `references/heuristics.md`）经受住了场测。
- 唯一命中在本工具自己的仓库里：`fixtures/waterfall-real-break/`（夹具，预期命中）与 `scripts/self-test.mjs`（真实 `process.on`，本就该报）。
- 场测顺带发现 `regex-literal-masking`（maskSource 不认正则字面量），已入库并修。

结论：三条规则的判据**不需要再收窄**，F4 结案。场测工具是临时脚本，未入库（判据本身已由夹具与自检覆盖）。

## 2026-11-21 误报收口与假绿显形（四笔，已修，回归用例在 scripts/self-test/）

- **member 锚点 Migration 源误报**：dsh-suggestion-chips 9 high / dsh-files 5 high 逐条对照指南原文全为误报——Migration 迁移目标代码（ctx.slots.inject/register、ctx.sessions.create、ctx.emit、ctx.tools.register）被抽成待报锚点。判据=成员锚点只从 Change 段非延续子句抽+替换对旧符号补锚；回归=guide-anchors.test.mjs 六用例 + self-test.mjs 抽取用例（removeBundle 断言随语义翻转）。
- **延续句锚点误报**：「keeps its form / unchanged」句里的 getSnapshot、subscribe、ATTACHMENT_* 被抽成待报锚点，插件本地同名函数（normalize.js:728 subscribe）撞车。判据=CONTINUITY_RE 延续句剔除+转折子句切分保破坏面；回归=guide-anchors.test.mjs 延续句/转折子句/常量延续三用例。
- **包路径尾点半角点漏报**：PKG_PATH_RE 子路径段把句尾句号吃进捕获（@deepseek-ai/dsh/commands.），带点形式比 import 必落空。判据=捕获后剥尾点；回归=guide-anchors.test.mjs 尾点剥离用例。
- **fleet 假绿与假绿显形**：profile 已声明但目录解析不到时 build 判 NOT_APPLICABLE ok:true、audit 硬造 overallScore:100（38 条假绿实测）。判据=目录未解析降 WARNING（score null 不伪造）+包名反查表（id↔包名不同名：turn-guard↔dsh-turn-guard、save-token↔dsh-plugin-save-token）+~/.dsh/plugins 候选根+宿主树守卫（解析进宿主包内的条目按内置模块跳过）；回归=fleet.test.mjs 卸载残留/反查/plugins 根/宿主树四用例。同日实测顺带发现 main 守卫软链 no-op（17 个脚本 argv[1] 与 import.meta.url 裸比较），已收口 lib/main-entry.mjs+源码门+软链端到端用例。

- **发现面盲区与失败块解析缺陷（2026-11-21 第二批）**：@linxin666/dsh-agents 装在 profiles/{web,desktop}/node_modules、宿主每次启动尝试激活并失败，却因从未挂进任何 patch 层而进不了 fleet 发现面；且 parseFailedPlugins 把 `failed to import:` 错误行当成插件名（单份日志 202 条里一半是垃圾块，真实插件 package 字段挂丢）。判据=解析器错误行先于插件名判定（Error:/failed to import: 两形态）+ fleet 宿主日志点名兜底发现（discoverHostLogOnlyPlugins，按解析目录 realpath 同一性去重）+ 失败关联目录双键（宿主按包名点名 dsh-suggest-actions ↔ patch 挂载名 dsh-suggestion-chips）。回归=fleet.test.mjs 解析与发现两用例。

## 2026-11-29 复盘（架构层三笔：同一类问题换调用点复发）

这三笔的共同形状不是「判据写错了」，而是**修法停在调用点、没回到归属层**，于是同一类问题在后来新写的代码里原样长回来。修法都改成回到归属层，并各加一道门禁。

- **词法层：关键字后的正则**（夹具 `regex-after-keyword`）。11-09 修 `regex-literal-masking` 时判据是「前一个字符属于运算符/括号集合」，`return /…/` 的前一个字符是字母，仍判除号，正则里的引号把后面整段代码吞成字符串——这次是漏报方向（真实的 `process.on` 泄漏读不到）。判据升到词法单元：前一个词是 `EXPRESSION_KEYWORDS` 且不在属性位（`obj.return / 2`）即正则起点；同时 `if (` 这类「关键字加括号」不再进 `calls`，关键字词表只在 `lib/scanner.mjs` 一份（`standards.mjs` 原自带的 `NON_CALL_PAREN_KEYWORDS` 删除）。回归=`self-test/lexer.test.mjs` 四用例（判据两侧都钉）。
- **fleet 构建判定与入口解析分家**。10-27 把入口解析收口到 `scanner.resolveEntryFile`（exports-only 冒烟误报），但 fleet 的 `checkBuild` 是后写的，自带一份「exports default → main → lib/index.js」，漏了 `exports["."]` 的 import/require 分支：已构建好的 exports-only 插件在看板上是 `UNBUILT / broken`。改为与 quick-smoke、env-doctor 共用同一份解析；工作区发现面读 package.json 也改走 `package-json.mjs`（带 BOM 的包不再被当成「不是插件」）。回归=`fleet.test.mjs` exports-only 用例（未构建→UNBUILT、已构建→OK 两侧）。
- **入口脚本的命令行契约**。逐个入口传 `--zz-unknown-flag` 实测：fleet-sweep / plugin-audit / env-heal 静默吞掉照常干活，code-scan / standards-scan / fix-peer-deps 报了但退出码 1，log-doctor / sync-skill / write-gate 抛堆栈。「未知参数要报错」此前靠每个入口自觉。新增 `lib/usage.mjs` 统一出口，补齐各入口，并加门禁 `self-test/cli-contract.test.mjs`：`scripts/` 下每个入口必须不吞、说明是哪个参数、不抛堆栈，新入口自动纳入。退出码不强拉齐——`run.mjs` / `fleet-sweep` / `run-log` 的 2 已被「有结论」占用，它们的用法错误保持 1。

同日顺带对齐一处文档与行为的落差：README 写「Node 22.13+，类型剥离默认关闭」，但 scanner 静态导入 `stripTypeScriptTypes`，Agent 运行时自带的 Node 20.x 上整包加载即抛 `SyntaxError`。改为用到才取，`engines` 下限改为默认路径的真实下限 `>=20.11`。

## 2026-11-29 第二批（三处「同一事实记在多处」，回归用例在 scripts/self-test/runlog.test.mjs 与 docs.test.mjs）

上一批的共同形状是「修法停在调用点」；这一批的共同形状是**同一个事实被抄在多处，靠人记得一起改**。三处都收成单一来源，并各加一道门禁。这批的缺陷不是线上报出来的，是通读本机 108 条运行台账与四份文档的修改次数翻出来的，所以不进上面的夹具表（没有可切片的扫描误报），记在这里。

- **运行日志的记录种类**。台账里只有 `run.mjs` 与宿主内工具写过：单独跑 `plugin-audit` / `env-doctor` / `fleet-sweep` 不留痕，v0.5.4、v0.5.5 两轮发布的「实测」在台账里完全不可见。铺开日志时先堵了一个洞：所有记录进同一份 `index.jsonl`，而 `run.mjs` 的极速路径靠 `getLatestSuccessfulRun` 找「上次全量通过」——一条只做了体检的记录，`scan` 不是 error、`criticalOrHigh` 是 null（当 0 算），在旧判据下满足全部成功条件。现在记录带 `kind`（run / audit / smoke / doctor / fleet），出结论的入口都留痕，极速路径、`doctor` 交叉核对、`show/sanitize --latest` 只认 run；单阶段工具（code-scan、quick-smoke、standards-scan）是 run 的零件，单独跑不记。回归=runlog.test.mjs「极速路径只认全量运行」「交叉核对只看全量运行」「三个入口都留痕」「宿主内记录带种类」。
- **日志写入的两个静默丢失**（铺开日志时被自检撞出来）。其一，文件名是毫秒时间戳加插件名，同一插件同一毫秒连写两条会重名，后一条覆盖前一条的明细，索引却留着两行——两行指向同一份内容。其二，带 scope 的包名（`@a/b`）直接拼进路径会落进不存在的子目录，整条日志被 catch 吞掉；本机台账 108 条里没有任何带 scope 的插件，与此吻合（无法直接证明，被吞的日志不留痕）。修法=重名加序号、文件名只留安全字符。回归=runlog.test.mjs「同一毫秒连写」「带 scope 的包名」。
- **自检曾会往真实台账里写**。自检里有三处直接拉起 `fleet-sweep` / `plugin-audit` 子进程且不隔离日志目录，日志铺开后每跑一次 `npm test`（含提交前钩子）就往用户台账塞记录。修法=在自检入口统一把 `DSH_PFA_RUNS_DIR` 指到临时目录（子进程继承），不逐个用例补；末节守卫核对真实台账两处日志根在自检前后行数不变。`DSH_PFA_NO_LOG` 的判定也从宿主内工具收进 `writeRunLog` 一处。
- **断言数写在四份文档 13 处**。三份 README 各改过 76 次、SKILL.md 64 次，相当一部分只是为了跟上这个数字；旧门禁自己另有一份写法表，徽章与英文简介的「N built-in checks」不在其中——rebase 后简介写着 313 而门禁是绿的。现在 `lib/doc-count.mjs` 只有一张写法表：`sync-doc-count.mjs`（`npm run docs:sync`）用它写，文档门禁用同一张表核对，表外的写法（「自检/断言/assert」附近出现别的数字）同样拦下。回归=docs.test.mjs「断言数同步」「文档里的断言数与实际一致」。
- **上游包去留状态抄成两份**。env-doctor 的 `RETIRED_PACKAGES` 与 plugin-audit 的 `RISKY_IMPORTS` 有 3 个包重叠，上游再移除一个包时漏改一处就是一类检查失明。收成 `lib/upstream-packages.mjs` 一张带 `removed` 标记的表，两类判据各取子集；门禁扫描非测试代码，这些包名不许再以字面量出现在别处。回归=docs.test.mjs「上游包去留表只有一份」。

## 2026-12-01 桌面巡检误报三笔（回归用例在 scripts/self-test/）

- **APP 目标版本被全局 `--target` 覆盖**。`fleet-sweep` 摘要已按平台写出 `app=0.2.2-rc.5`，但 `inspectPluginItem` 用 `targetVersion || platformTarget`，显式传 npm `0.2.3-alpha.3` 时桌面条目仍按 alpha.3 审计，React 19 等要求被误报。判据=APP 的 `platformTarget` 必须优先，`--target` 只修饰 Web/核心条目；每条结果新增 `targetVersion` 便于回溯。回归=`fleet.test.mjs`「APP 插件按桌面宿主版本审计」。
- **web 宿主日志污染 desktop 看板**。`diagnoseLogs` 已从 startup 头部解析 `meta.profile`，但 fleet 把失败记录拍平成全局 Map，导致 desktop 条目关联 `~/.dsh/profiles/web/...` 的模块错误。判据=安装条目按 profile 分桶读取失败记录，目录键也按同 profile 解析；工作区与未知 profile 的 HOST-LOG 条目才使用全局兜底。回归=`fleet.test.mjs`「安装插件只关联同 profile 的宿主日志」。
- **`dsh-client-store` 静态链接被报成 Node 包缺失**。官方 `v0.2.3-alpha.2/client-packages-dynamic-plugins` 指南明确它仍静态链接、不以 Node 包形式存在；审计的浏览器共享模块白名单漏了它，桌面看板因此把多款正常客户端插件判为 broken。判据=把它纳入 `CLIENT_PLATFORM_MODULES`，浏览器 import 不再做物理包存在性检查。回归=`review.test.mjs`「dsh-client-store 静态链接模块不按 Node 包缺失误报」。

## 2026-12-01 高频迭代能力识别（回归用例在 scripts/self-test/host-capabilities.test.mjs）

- **Node 与 React 按具体版本阈值猜能力**。Node 在宿主 `engines.node` 缺失时回退到 `0.2.3-alpha.1` 阈值，React 19 审计回退到 `0.2.3-alpha.2` 阈值；桌面 APP 与 npm 宿主错位、未来版本或跳过中间版本时会误报。修法=新增 `lib/host-capabilities.mjs`，Node 只读宿主 `engines.node`，React 从 `dsh-web-frontend` 依赖声明提取主版本与最低兼容版本，ToolRegistry 从 `dsh-tools` 类型/源码读取方法，客户端静态模块从 Web 前端 bundle 的 `__ModuleLoader__.load({id})` 与模块表键提取；APP 通过 asar 只读文件表与文件内容走同一探测逻辑。能力缺失返回 unknown，不再按版本猜。回归=Node 无引擎声明时 unknown、React 18/19 与任意版本号交叉验证、ToolRegistry 四方法、客户端静态模块两种 bundle 写法。
- **根目录 `client.js` 未被识别为客户端文件**。旧正则只匹配 `client/` 目录或 `*.client.js`，根目录 `client.js` 走 Node 包物理存在性检查，导致浏览器静态模块被误报缺失。修法=客户端文件形态补根目录 `client.js`/`web.js`/`ui.js`。回归=`review.test.mjs` 的 `dsh-client-store` 用例。

## 2026-12-19 实机误报收口（十一处，回归用例在 scripts/self-test/ 各小节）

来源是对本机真实集群的逐条核对（三路子代理均因模型繁忙失败，改由主代理自审）。基线：巡检 71 条里高危 10、需优化 45、健康 16。修后同机 61 条里高危 3、需优化 43、健康 13、未体检 2。剩下的三条高危逐条核对成立：桌面端 `@deepseek-ai/dsh-hooks-claude-code` 引用的 `dsh-hook-protocol` 确实无处可解析；`@linxin666/dsh-client-ui-task-board` 用 `globalThis.__dshTaskboardApplied` 防重复挂载，按上游原文确属全局旁路。

- **测试文件进了常设规则**。`@linxin666/dsh-pet` 随包发布 `src/client/renderers/live2d/runtime.test.ts`，测试里给 `window.__dshPetLive2d` 赋 mock 被判两条 HIGH，standards 0 分、整个插件高危。判据见 `heuristics.md` 第九节第 1 条。回归=`standards.test.mjs`「规则不扫测试文件」。
- **宿主包面缺包没查插件侧能否解析**。web 端 `@deepseek-ai/dsh-hooks-claude-code` 引用的 `@deepseek-ai/dsh-hook-protocol` 装在同 profile 的 `node_modules` 里、插件正常运行，却被判 HIGH 高危。判据=先沿 Node 解析规则逐级向上找，找得到降 INFO。回归=`fleet.test.mjs`「宿主包面缺包时先查插件侧能否解析」。
- **spawn 子进程垫片被套用热重载规则**。`dsh-agy-link` 的 `dist/mcp-sanitize.mjs` 由 `dist/index.js` 按文件名落盘后拉起，在子进程里挂 SIGINT 与 SIGTERM，被判 HIGH「外部生命周期资源未闭环注销」。判据见第九节第 3 条。回归=`standards.test.mjs`「标了 separateProcess 的 spawn 垫片」与 `fleet.test.mjs`「按文件名被 child_process 调用方引用」。
- **一处共享状态记成三条 HIGH**。task-board 的同一个全局变量读一次写两次，三条 HIGH 把 standards 扣到 55。判据=按标识符归并，其余行进 `alsoLines`。回归=`standards.test.mjs`「同一处共享状态只记一条」。
- **开发依赖的类型包按严格 semver 误判**。`@types/react` 写 `~19.3.2`、桌面宿主 React 是 19.3.1，同一插件 web 端健康、桌面端需优化，实机八条。判据见第九节第 5 条。回归=`host-capabilities.test.mjs`「开发依赖里的 React 类型只差补丁号不算未覆盖」。
- **陈旧宿主日志挂到现装插件上**。巡检把最近五份日志里的失败一律关联：十一月的三份旧启动日志（宿主 0.2.2-rc.1 到 0.2.3-alpha.2，其中一次是宿主自身安装损坏、一百多个官方与第三方插件全部 import 失败）让九个正在运行的插件背上「宿主日志异常」，还凭旧日志凭空造出八个并不在挂载名册里的条目。判据见第九节第 6 条。回归=`fleet.test.mjs`「旧启动、旧宿主与轮转备份日志」「最新启动日志跑在旧宿主上」「宿主日志异常注明来源」。
- **没体检的条目显示正常健康并计入健康数**。`workspace-changes` 是宿主内置包、没有可审目录，看板写「正常健康」。判据=标「未体检」单独计数、不计入健康。回归=`fleet.test.mjs`「没体检的条目不算健康」。
- **看板名称截断到 26 字符**。`@linxin666/dsh-client-ui-task-board` 被切成 `@linxin666/dsh-client-ui-t`，与别的同前缀插件分不清；问题文本切到 32 字符且无标记，最关键的包名恰好被切掉。判据=名称列按最长名称取宽；问题文本重定向时给全文，终端里按屏宽截并带「…」；同名多行时平台列补 profile；告警榜每行带 profile。回归=`fleet.test.mjs`「名称不截断」。
- **巡检线程池每个任务挂一次 error 监听**。实机冷缓存每次四条 `MaxListenersExceededWarning`；线程中途死掉时在途任务等不到回包会永久挂起。判据=每个线程一个 error 与一个 exit 监听，统一结算在途任务，线程死后本车道收工、任务交回同步路径。回归=`fleet.test.mjs`「单线程连跑超过 10 个任务」「线程中途死掉」。
- **密钥门四处**。带前缀的密钥名（`app_secret`、`db_password`、`jwt_secret`、`authToken`）与 JSON 带引号的键全漏；`your-api-key-here`、`placeholder` 被当密钥；一个字面量记两条；子目录读不到照给通过。判据见第九节第 8 条。回归=`gate-rules.test.mjs`「带前缀的密钥名与带引号的键」「占位值不是密钥」「子目录读不到时判不完整」。修去重时判断方向写反，是本轮新加的用例自己抓出来的。
- **符号索引不跟软链**。包目录是软链时整个包从索引里消失，符号报不存在（pnpm 布局会中招；本机宿主是 npm 安装未触发，探针复现）。判据见第九节第 9 条。回归=`host-index.test.mjs`「索引走软链」「证据带绝对路径」「seams 宿主侧证据带绝对路径」。

## 2026-12-20 方案二实测收口与索引提速（回归用例在 scripts/self-test/ 各小节）

- **`host-index` s4 体积与反序列化反向退化**：s4 存全量 posting 导致高频词（高达 17,832 文件）把单版本索引撑大 2.82 倍（2.89 MB → 8.16 MB gzip），单符号查询仍需 538ms；且旧 schema 索引与 `fleet-audit-v1..v4.json` 从不回收。修法=升 s5 仅对 `<= NARROW_MAX`（2000）存完整列表、高频词留前 `KEEP_FILES` 条并标 `c:1`，`segmentCandidates` 跳过高频段用低频段收窄；新增 `fastRootStamp` 两级快速新鲜度校验（`--verify-index` 可强校）；落盘自动回收同版本旧 schema 索引与旧 `fleet-audit-v*.json`。回归=`host-index.test.mjs` s5 用例。
- **运行日志追溯缺口与自检环境泄漏**：`writeRunLog` 未读取 `toolStamp()` 传入的 `payload.toolDir`，导致 `fleet`/`audit`/`doctor` 全部日志 `toolCommit: null` 且泄漏顶层 `toolDir`；`self-test.mjs` 未剥离 `DSH_PFA_NO_LOG` 且 4 处 `finally` 直接 `delete DSH_PFA_RUNS_DIR`。修法=`writeRunLog` 优先 `opts.toolDir` 再回退 `payload.toolDir` 并剥离顶层 `toolDir`；自检入口清 `DSH_PFA_NO_LOG`、4 处改回写 `SELF_TEST_RUNS`。回归=`runlog.test.mjs`。
- **门禁、日志诊断与看板自明性收口**：`gate-rules` 密钥门默认跳过 `fixtures/` 与测试文件（`--include-tests` 可含入）；`log-doctor` 默认过滤非宿主日志（`^(?:startup-|dsh-)`，披露 `skippedNonHost`，`--all-logs` 可全含）；`run-log doctor` 改为按插件去重取最近一次 `run`；`fleet-sweep` 修正拼写字段 `unauded` → `unaudited` 并保序聚合重复 `issues`（`×N`）；`engine.mjs` 紧凑摘要补齐第五维 `规范` 分；`standardsScore` LOW 扣分封顶 20 分；指南后台刷新改为同级临时副本 fetch+reset 后原子替换。
- **三入口能力对齐**：`cli.mjs` 补齐 `seams`/`gate`/`audit`/`heal` 子命令；原生插件 `lib/index.js` 补齐 `ctx.fastAdapt.seams`/`gate` 服务及 `dsh_fast_adapt_seams`/`dsh_fast_adapt_gate` 工具。
- **DSH 0.3.0-rc.4 真机启用复测收口（8 处）**：① `env-doctor` 与 `fleet-sweep` 合并扫描 `profiles/<p>/package.json#dsh.profile.bundles`（解决 `dsh plugin add` 启用插件后 `registered: false` / 巡检漏发现盲区）；② `dsh_fast_adapt_batch` 改为串行逐插件执行，消除单线程 `Promise.all` 事件循环争用导致的 `smoke-slow-boot` P1 假阳性；③ DSH 0.3+ 上 `peerDependencies` 不覆盖目标宿主从 INFO/P3 升为 HIGH/P0（与宿主准入硬拒 `dsh-workbuddy-image` 一致）；④ `dropStaleLogRuns` 上收至 `log-doctor.mjs` 并接入 `run-log doctor`（过滤 11 月旧宿主启动日志污染，`--all-history` 可回看）；⑤ `discoverWorkspacePlugins` 对根目录补 `isPluginForm` 过滤（不再把 `orca` 等非 DSH 仓误判为高危插件）；⑥ `env-heal` 新增 `--include-high` 并披露跳过的 `high` 覆盖层数；⑦ `host-index` 新增常驻进程内存缓存（`source: 'memory-cache'`）；⑧ `/fast-adapt` 斜杠命令补齐 `seams` 与 `gate`。
- **DSH v0.3.0-rc.4 / v0.3.0-rc.5 / v0.4.0-alpha.1 MECE 适配收口**：① `upstream-packages.mjs` 录入已废弃/移除包 `@deepseek-ai/dsh-agent-tool-presentation`；② `guide-parser.mjs` 支持捕获 `no longer exports` / `drops` / `removes` 否定导出裸标识符（修复 `parentAgentOptionsForDelegation` 漏提）；③ `standards.mjs` 的 `WATERFALL_EVENTS` 新增 `agent/request-finish`，并新增第 10 条规则 `cordis-event-options-boolean`（精准拦截 `ctx.on()`/`ctx.once()` 布尔第三参数）；④ `host-index.test.mjs` 对齐内存缓存返回值（`memory-cache` vs `verify: true` → `cache`）。

## 待入库（有事故记录、还没切片）

- 扫描根重复报：`src` 与同级 `client`/`web`/`ui` 一并扫，`lib`/`dist` 是构建产物只在没有源码根时退回，否则同一处命中按两份文件重复报（2026-10-25 实录）。
- 同名符号撞车：插件里的 `path.resolve()` 与指南里的 `runtime.resolve()`（`references/heuristics.md` 规则 3）。
- **夹具 mock 宿主树被 .gitignore 吞出库（2026-11-21 第三批，已修）**：全局 `node_modules/` 规则把 subpath-not-exported 夹具的模拟宿主树吞出版本库——磁盘有树本机全绿、CI 检出无树夹具必红，随 0.5.0/0.5.1 发布出去（resolvePackageSubpathOnHost 返回 unknown 被夹具门判红）。判据=`!fixtures/**/node_modules/` 负模式入库+自检「夹具资产全部入库」断言（fixtures/ 下每个磁盘文件必须被 git 追踪）；回归=fixtures.test.mjs 入库断言。
- **doctor 交叉核对夹具毫秒竞态（2026-11-21 第三批，已修）**：startup 日志夹具写在 cleanRun.time 之前，log-hit-scan-clean 判定实际依赖「写入与取时落在同一整数毫秒」（run.time ISO 截断 floor、mtime 亚毫秒精度，跨毫秒边界则 mtime 早于 runTime 被判 host-log-stale）——同一提交 Windows CI main 绿 tag 红实录 flaky。判据=夹具 utimes 显式封闭到 run.time+1min（语义即「失败是当下的不是历史遗留」）；回归=self-test.mjs doctor 用例。
- **`dshReleases` 的开放式键被当成未覆盖（2026-12-19 发现，未动）**：`dsh-context` 写的是 `"0.2.2-rc.1+": "compatible"`，`compatPatchFor` 只认与目标宿主逐字相等的键，于是建议再补一条 `0.3.0-rc.4`。上游文档快照与宿主实现里都查不到 `dshReleases` 与 `dsh.compatibility` 的定义，加号语义无从核实，未动。
- **缓存目录残留旧版本文件（2026-12-19 发现，未动）**：`fleet-audit-v1` 到 `v3` 的缓存文件换版本后不清理，一直留在 `~/.cache/dsh-plugin-fast-adapt/`。本轮把缓存升到 v5，同样没有清理 v4。
- **git 钩子环境泄漏改写调用方仓库（2026-12-19，已修）**：在链接 worktree 里提交触发 `pre-commit` 自检时，git 给钩子注入绝对 `GIT_DIR` 与绝对 `GIT_INDEX_FILE`（主工作树只给相对 `GIT_INDEX_FILE=.git/index`，所以平时不显形）；自检里练 `git init` / `git commit` / `git push -u origin` 的用例继承了它们，全部落在调用方仓库上——三个假提交（`x`、`init`、`init`）写进当前分支并推到 origin，共享 `config` 被写进 `core.bare=true` 与测试身份 `Test <test@example.com>`。止损=备份后修复 config（还原 `core.bare=false`、删测试身份与假上游）、分支与索引退回原提交、本地假跟踪引用删除；远端暴露面核对=被推的树相对远端 main 零新增文件、零本机路径、零密钥，未公开内容没有外泄，垃圾分支的去留由用户定。根因修法=`gitChildEnv` 剥离仓库定向变量（`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_COMMON_DIR`、对象目录、`GIT_PREFIX`、`GIT_AUTHOR_*`、`GIT_COMMITTER_*` 等），`pre-commit` 钩子同名单再 `unset` 一道。回归=`proc-env.test.mjs`「钩子注入的仓库定向变量被剥离」「链接 worktree 的 pre-commit 环境不再带偏临时仓库」（不净化对照复现事故）。
- **Windows 上异步 typecheck 把工具链缺失误判成编译失败（2026-12-19，已修，0.7.3 CI 实录）**：`runNpmScriptAsync` 用 `shell: true` 启动 runner，Windows 下找不到 pnpm 时不出 `error` 事件而是 `close` 非零（cmd 9009）；`close` 分支没有 `toolchainMissing` 判定，被判 FAIL 而非 SKIPPED，run.mjs 退出码 2，Windows CI 的 plan-b 用例红（macOS 与 Linux 走 ENOENT 的 `error` 分支不受影响）。修法=`close` 分支补同契约的 SKIPPED 判定与文案；回归=既有 plan-b 用例在 Windows CI 上覆盖。
