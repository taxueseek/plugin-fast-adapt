# 启发式规则与降噪依据

这个技能不做精确语义分析，也不引入 AST 依赖。它用一组启发式规则从官方指南里抽锚点，再扫插件代码做匹配。规则不多，但每一条都对应一类实测误报。

## 一、锚点从哪来

官方 upgrade-guide 的格式是固定的：

```
---
kind: upgrade-guide
description: "..."
---

# 标题
## Change      —— 什么变了
## Migration   —— 怎么改
```

从这个格式里抽三类锚点：

| 类型 | 抽法 | 用途 |
| --- | --- | --- |
| `packages` | `@deepseek-ai/*` 全匹配 | 插件 import 了已移除或已改名的包 |
| `members` | 完整点链（`ctx.tools.presentAs`）+ 裸调用（`installBundle(`） | 插件调用了已移除的方法或字段 |
| `codes` | Change 段里的连字符字符串 | 插件字符串里出现已变更的错误码或事件名 |

## 二、四条降噪规则

初版用朴素正则，扫 session-digger 插件报了 **12 处命中，逐一核对后 12 处全是误报**。下面四条规则就是这次复盘的结果。

### 规则 1：扫描器跳过注释和字符串，但单独收集字符串内容

注释里写 `@deepseek-ai/dsh-settings` 只是说明文字，不是代码调用。字符串里写 `mode: 'read-only'` 是示例值，不是变更项。

实现上不是「用正则排除」，而是先用状态机给每个字符打上 `code` / `comment` / `string` 标记，注释区替换成空格（保持长度），字符串原地保留。这样：

- 注释里的同名词不会被匹配
- 字符串内容单独收进 `strings` 字段，供错误码一类锚点使用
- 匹配到的下标和原文对得上，行号不会错位

**实测**：三行注释/字符串，初版报 3 处「源码契约冲突」，现在 0 处。

**正则字面量（两次同根因）**：状态机还得认正则——正则里的引号不是字符串边界，否则会从正则起把后面的代码整段吞成字符串。「这个 `/` 是不是正则起点」按**前一个词法单元**判，不按前一个字符判：前一个是运算符/括号/标点，或者前一个词是 `return` / `typeof` / `case` 这类后面跟表达式的关键字，就是正则；前面是标识符、数字、属性访问（`obj.return / 2`），就是除号。2026-11-09 只按字符集修（`regex-literal-masking`），`return /['"]/` 仍漏；2026-11-29 补齐关键字一侧（`regex-after-keyword`）。关键字词表只在 `lib/scanner.mjs` 存一份，「`if (` 不是函数调用」也从它取。

### 规则 2：完整点链优先，父链丢弃

抽 `ctx.tools.presentAs` 而不是 `ctx.tools` 加 `tools.presentAs`。前者精确，后者里的 `ctx.tools` 在几乎任何插件里都会出现。

过滤规则：如果锚点 `m` 是另一个锚点的前缀（`other.startsWith(m + '.')`），丢掉 `m`。

裸名不参与这条规则。`installBundle` 是 `import` 进来的函数，插件里往往就是裸调，不能因为存在 `pluginManager.installBundle` 就丢掉它。

### 规则 3：通用词和短名不进锚点表

`register`、`resolve`、`readFile` 这类词在任何插件里都会出现，拿它们匹配只会制造噪音。

- 裸名最小长度 8
- 带点锚点看末段，最小长度 6
- 维护一份通用词表（`GENERIC_MEMBERS`），含 `register`、`resolve`、`readFile`、`stringify`、`initialize`、`configure` 等

**实测**：`resolve` 是 Node 的 `path.resolve()`，guide 说的是 `runtime.resolve()`，纯同名撞车。

### 规则 4：迁移目标不算问题

guide 的 Migration 说的是「把 A 改成 B」。A 是问题，B 是解决方案。插件如果已经用了 B，说明适配过了，报了只是噪音。

识别替换对的两条路：

1. 严格配对：`Replace X with Y`、`X → Y`、`X becomes Y`
2. 宽松兜底：`with` / `using` / `by` 后面的符号一律视为新符号

第二条是必要的，因为真实 guide 常写成 `Replace A or B with C.`，严格配对会漏掉 C。

**实测**：argo 插件报了 `startActivation` 命中，而 guide 说 `startActivation` 正是迁移目标，插件已经适配过了。

### 规则 5：成员锚点只从 Change 段的非延续子句抽（2026-11-21 实测收口）

规则 4 只处理「Migration 里写明了替换对」的形态。实测 dsh-suggestion-chips 与 dsh-files 两个**在 rc.5 上正常运行**的插件各扫出 10 与 12 条命中，逐条对照指南原文与代码现场，14 条 high 里 12 条是误报，根源全在锚点来源：

1. **Migration 段的迁移目标代码成了锚点**。`ctx.slots.inject` / `ctx.sessions.create` / `ctx.emit` 都出现在 Migration 的「新写法」示例里——插件用的正是这些新 API，报了就是打脸规则 4 的承诺。修法：成员链与裸调用不再从 Change+Migration 全文抽，只从 Change 段抽；破坏面只在 Migration 出现的，由替换对旧符号补锚兜住召回（含 `Replace A or B with C` 的 or 同伴与 `X instead of Y` 的方向判定——Y 才是旧符号）。
2. **Change 段延续句里的没坏符号成了锚点**。指南常顺带写「`getSnapshot()` and `subscribe()` keeps its form」「every `ATTACHMENT_*` code are unchanged」来划定不动的边界，全量抽取把这些没坏的符号也变成待报锚点，插件里本地 store 的同名 `subscribe`、composer shell 的 `getSnapshot` 全被报成 high。修法：Change 段先按句读切子句（逗号+but/however 是语义翻转点，整句一刀切会把转折子句里的破坏面一起丢掉——丢召回），含延续标记（keeps its form / unchanged / remains valid / still works）的子句整体剔除，其余子句照常抽。判据只收「正向延续」表述，`no compatibility alias` 是破坏面表述，绝不能进延续词表。
3. **仍未机械可判的残类**：`ctx.tools.register` 一类「同名 API 语义变更」（如早期 guide 的 Change 段写「`register(definition, { when })` adds a condition」——API 没改名，只是旧用法坏了；注：`{ when }` 选项已于 `v0.2.3-alpha.2` 的 `tool-registry-roots` 正式移除并改由 `AgentToolRegistry` 取代）。锚点抽取无法区分插件用的是旧用法还是新选项，除非做调用形状分析（超出词法扫描的边界）。这类命中保留为触碰点级信号，人工看一眼新选项是否已采用。

**实测前后对比**：dsh-suggestion-chips 10 条 → 2 条（剩 1 high 触碰点 + 1 info），dsh-files 12 条 → 8 条（4 high 误报消失，`data-plugin-css` 是真命中保留——指南明说 no longer carry，插件 dock.tsx:46 还在用）。

### 规则 6：包路径尾点半角点剥离（漏报方向）

子路径正则 `@deepseek-ai/[a-z0-9][\w-]*(?:/[a-z0-9][\w.-]*)*` 的 `[\w.-]*` 会把紧跟的句号吃进捕获（`@deepseek-ai/dsh/commands.` 句尾形态）。拿带点形式去比插件源码的 import 必然落空——官方指南句尾紧跟句号是常态。修法：捕获后统一剥尾点再入锚点。这是与误报对称的漏报类：扫描器安静不等于查过。

## 三、常量锚点只从 Change 段抽

`read-only`、`max-tokens` 这类连字符字符串在 Migration 段里往往是示例值（`Its default mode is 'read-only'`），不是变更项。

Change 段描述的是「什么变了」，里面的连字符字符串才是真正的错误码或事件名（`fails with 'sandbox-unavailable'`）。

**实测**：argo 插件报的 6 处命中里，4 处是 `read-only`、1 处是 `max-tokens`，全是 Migration 段里的示例值。

## 四、匹配规则：对象后缀

锚点 `a.b` 匹配插件里的 `x.y`，要同时满足：

1. 末段相同：`a` 的最后一段等于 `y`
2. 末段长度 ≥ 6
3. 对象部分互为后缀：`x === a_obj`，或 `x` 以 `.a_obj` 结尾，或 `a_obj` 以 `.x` 结尾

第 3 条解决两类问题：

- **防误报**：`engines.dsh` 不匹配 `result.dsh`（对象不同，纯末段相同会撞车）
- **保召回**：`sessionTitle.register` 匹配 `ctx.sessionTitle.register`（长对象以短对象结尾）

## 五、版本启发式

不盲目取 `latest`。本机完全可能跑在 `next` 或 `alpha` 线上，比 `latest` 还新。

读 npm 的 `dist-tags`，然后判断本机在官方通道里的位置：

| 判定 | 条件 | 动作 |
| --- | --- | --- |
| `up-to-date-on-channel` | 本机版本等于某通道版本 | 无目标版本，收工 |
| `ahead-of-upstream` | 本机高于所有通道 | 无目标版本，收工 |
| `upgrade-available` | 有通道版本高于本机 | 取官方所有通道的最高版本 |
| `unknown-local` | 没检测到本机版本 | 退回 `latest`，标注需人工确认 |

取官方所有通道的最高版本（2026-10-24 实测修正：旧逻辑取「最低的高版本」，
在多通道场景会选中 alpha 通道的 0.2.1-alpha.5，而宿主实际跑的是 next 的 0.2.1-rc.3——
适配目标跟着宿主真实版本走才有意义，选 alpha 会漏掉 rc 线的变更）。

prerelease 比较要正确处理：`0.2.1-rc.3 > 0.2.1-rc.2`，但 `0.2.1-rc.3 < 0.2.1`（正式版高于同名预发布版）。

## 五点五、包名词义门（第五层降噪，2026-10-24 实测新增）

**规则**：包名锚点只收「包名与移除/改名动词同句」的提及（removed / retired / renamed /
deleted / dropped / no longer / replaced by / moved to），对 Change 和 Migration 两段分别
逐句判定。

**实测依据**：dsh-files（SDK 对齐 0.2.1-rc.3 的最潮插件）被报 3 处 critical package 命中，
逐一核对全是语境引用——v0.2.1-alpha.1/tool-presentation-mode 的 Change 写的是
「The `mode` fields of `@deepseek-ai/dsh-tools` accept only `native` or `ptc`」，
讲的是字段取值，包没被移除。旧的无差别抽取把所有 import dsh-tools 的插件全报成
「import 了已移除包」。加语义门后 dsh-files 3 → 0，dsh-ledger 1 → 0。

## 六、已知局限

- **官方指南不覆盖所有破坏性变更**。它记录的是官方认为需要通知的变更。包废弃（如 `@deepseek-ai/dsh-client-runtime`）在实测的指南里查不到，那一类要靠 `env-doctor` 的覆盖层巡检兜。
- **同名符号仍可能撞车**。规则 3 和第四节能挡掉大部分，但 `path.resolve()` 和 `runtime.resolve()` 这种只能靠人看上下文判断。
- **不验证运行时行为**。这个技能只做静态匹配，不加载插件、不跑沙箱。要验证「改完能不能跑」，需要真宿主冷启动。
- **包名替换对识别不到 @scope 形式**。Migration 里「renamed to `@deepseek-ai/xxx`」的新包名不进 introduced（替换对正则不匹配含 `@`/`/` 的符号），import 新包仍可能被报，靠人看上下文。
- **spawn 子进程脚本只在「按文件名字面量被引用」时识别得出**：没有 shebang、也没挂进 `package.json#bin` 的子进程脚本，只有当包内某个导入 `child_process` 的文件用字面量写出它的文件名、且它没有被任何文件 import 时，才按独立进程处理（第九节第 3 条）。脚本名由变量拼接或从配置读来时仍与常规内部模块分不开，继续按常规规则校验，由人工按需豁免。
- **`--clone` 需要网络**。npm registry 和 git clone 都有超时，失败会明确报错。

## 七、审计与常设规则收窄依据（2026-11-27 实测四项）

1. **`cordis.patch.yml` 的 `!!js` 上下文门**：结合宿主 `@deepseek-ai/cordis-plugin-loader` 的 `validateOptions`，`config` 子树与引号式 `disabled` JS 表达式（如按 `profileContext` 开关插件）属于合法用法，`#` 注释行不生效；仅 `id`/`name`/`group`/`inject`/`isolate`/`intercept` 等条目元数据禁止 `!!js`（P0），`disabled: !!js true` 这类裸布尔字面量报 P1 提示改写。
2. **`waterfall-missing-next` 实参委托识别**：除了函数体代码区直接调用裸 `next(`，`helper(options, next)` 一类把 `next` 作为函数调用实参委托给下游也是合法透传（实测 `dsh-llm-verifier` `iot.stream(options, next)`）；判定限定在代码区实参位且排除控制流关键字、嵌套函数形参与赋值/注释误算，防止漏报真断链。
3. **生命周期维度 4 与独立 CLI 边界**：`plugin-audit` 放弃裸 `callNames.has('on')`，改按完整成员链聚焦长驻外部资源（`process.on`/`addEventListener`/`watch`）与代码区原生 `setInterval(`，自然放行 Cordis 托管的 `ctx.on` 与短生命周期流 `req.on`；同时 `package.json#bin` 或带 Node shebang 的独立子进程脚本（非 `main`/`exports` 入口）不套用 Cordis 热重载清理规则。
4. **`@deepseek-ai/schemastery` 依赖分层措辞**：Cordis 4.1+ 通过 Standard Schema（`Config["~standard"].validate()`）校验配置，不再因私装副本触发 `instanceof` 校验失效；`cordis`/`@deepseek-ai/cordis`/`@deepseek-ai/dsh`/裸 `schemastery` 保持 P0，已加作用域的 `@deepseek-ai/schemastery` 拆为 P1 契约建议，依据对齐官方发布文档与 `.volatile()` 版本一致性。

## 八、出生证静态门判据（2026-12-18 方案 A 新增三条）

借鉴面是官方 plugin-dev validator 的结构检查，但每条都按本仓的误报纪律收窄过，且各配两侧夹具（必红与必绿），只进 `write-gate` 不进 `run.mjs`：

1. **清单门**：`.claude-plugin/plugin.json` 存在才查（DSH 原生插件无此清单，缺席诚实跳过并披露）；`name` 须小写 kebab、`version` 须语义版本。此门只管清单形状，不管与 `package.json` 的版本一致性（那条由 `release-rules` 在发本仓自己时管，对象插件发自己时用户自理）。
2. **命名门**：判据刻意只剩骨架必然满足、漂移必然破坏的三点——包名登记一致、loaderId 合法、静态注册工具名与登记清单双向对账。查过一轮更严的版本（登记工具必须逐个在入口出现、服务名必须有类导出），发现脚手架对五形态统一登记工具名与服务名，严查必然误杀干净骨架，故收窄：入口无静态注册调用时跳过工具子项并在 detail 披露，归 `smoke` 门管；形态混用（默认导出与具名 `name`/`apply` 并存）仍判红。两条窄判据各有夹具钉住（`gate-naming-drift` 必红；干净五形态必绿的断言在自检里）。
3. **密钥门**：只收带前缀形态（sk-、gh 前缀、AKIA、私钥头）与显式密钥赋值，不收裸长串——裸长串的误报面（哈希、夹具、文档示例）与本仓前科同型。拼接构造的密钥（`'sk-' + ...`）静态扫不到前缀，属明确披露的静态边界，不假装覆盖。命中只报文件、行号、形态与长度，绝不回显原文，是因为出生证会进日志与 PR 草案，密钥片段本身就是泄漏。

## 九、审计与巡检判据收窄（2026-12-19 实机误报收口）

来源是对本机真实插件集群的逐条核对：巡检看板十条「高危」里约七条站不住，另有九个正常运行的插件背着宿主日志异常。每条判据都配了「旧实现必红」的回归用例，出处与数字见 `incident-ledger.md` 同日条目。

1. **常设规则不扫测试文件**。按路径判：`test/`、`tests/`、`__tests__/`、`__mocks__/` 目录，或 `*.test.*`、`*.spec.*` 文件，两种分隔符都认。测试不随插件装载，里面给全局赋 mock 是在验证行为，不是「共享状态没有所有者」。与同步 I/O 规则的豁免面同一条，只是此前只有后者在用。
2. **宿主包面缺包先查插件侧能否解析**。「宿主包面没有」与「装载会失败」是两件事：从引用文件所在目录沿 Node 解析规则逐级向上找 `node_modules/<包名>/package.json`，找得到就只给 INFO（披露它不在宿主包面、靠插件侧副本解析、留意版本漂移），找不到才 HIGH。peer 副本装在同 profile 的共享 `node_modules` 里是常见形态，桌面端 asar 宿主同理。
3. **独立进程脚本不套用宿主内规则**。shebang 与 `bin` 入口之外，再认一种：被包内导入 `child_process` 的文件按文件名字面量引用、且没有被任何文件 import（含不带 `from` 的副作用导入）的源文件，是 spawn 出去的子进程垫片。它不装载进宿主，进程退出即释放，生命周期配对与模块顶层状态两条规则对它不成立；同一个文件只要也被 import，就同时跑在宿主进程里，规则照常成立。
4. **一处共享状态只记一条**。同一个全局旁路标识符（或同一个被导出的模块级可变量）的读、写、再写各占一行时，首个命中行留给定位，其余行并进 `alsoLines`，不再一处违规数成三条 HIGH。顺带修掉 `===` 被当成赋值的误计：现在它与后面的真赋值归并为同一条。
5. **开发依赖按 React 主版本判**。`peerDependencies` 的范围必须真的含宿主那一版（严格 semver，沿用）；`devDependencies` 只要求跟上宿主主版本——任一 `||` 分支的下界主版本等于宿主主版本，或该分支覆盖 `<主版本>.0.0`。`@types/react` 比运行时新一个补丁号不是兼容问题，否则同一个插件会在 web 端健康、桌面端需优化。
6. **宿主日志只留当前这次启动的证据**。巡检关联宿主日志前先按 profile 归并：启动日志每个 profile 只留最新一份；最新那份记的宿主版本与该 profile 当前宿主版本不同则丢弃；文件名带轮转或备份后缀的不是在写的活日志。被丢弃的日志与条数在看板和 JSON 里如实披露，不静默扔。读不到 meta（无版本、无 profile）的启动日志无法核对新旧，保留并计数——不因为读不到就丢证据。保留下来的失败记录带来源（哪次启动、哪个宿主版本）。
7. **没审过不等于健康**。没有分数也没有问题的条目（宿主内置包、没有可审目录）在看板标「未体检」，单独计数，不计入健康数；四类互斥，加总等于总数。
8. **密钥名的边界与占位值**。密钥名允许 snake_case、kebab-case 前缀段（`app_secret`、`db_password`、`jwt_secret`、`authToken`）与带引号的键（JSON、YAML）：旧判据用 `\b` 卡名字，`_` 是单词字符，带前缀的名字全漏。占位值不是密钥——含 your、example、placeholder、`<…>`、`${…}` 一类标记，或不同字符数不超过四个，或值本身就是键名——只对「显式密钥赋值」形态生效，带前缀的密钥自带判别力不做豁免。同一行里一段字面量只记一次（前缀形态先记）。扫描面有读不到的目录或文件时判不完整、不给通过。
9. **符号索引走软链**。pnpm 一类布局把包目录做成软链，`readdirSync` 的目录项类型不跟软链，不处理的话整个包从索引里消失、里面的符号一律报不存在。按真实路径去重与防环；列到却读不出内容的文件记入 `unreadableFiles`、不计入已扫文件数。证据除内部编码的 `file`（搜索根序号加相对路径）外给 `abs` 绝对路径。
