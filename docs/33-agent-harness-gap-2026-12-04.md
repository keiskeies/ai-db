# Agent Harness 对标与优化方案（2026-12-04）

本文对 AiDB Agent 与 Claude Code / Codex CLI / Qoder / WorkBuddy 类 Agent 做一次 **harness 层面**的差距评估，并给出可落地的分期方案。所有 `file:line` 均为 2026-12-04 核对的锚点，**改动前请重新确认**。

本文只写方案、验收与回归，不改代码。

---

## 0. 结论

- **领先面**：上下文压缩、审批体系、注入防护、证据核对、MCP 双向、离线评测、模型兼容兜底、口径澄清，这八项已超过多数通用 vibe coding 工具，属于「不要照抄、要守住」的部分。
- **差距**：收敛为 7 项——成本/吞吐（G1–G2）、安全与体验（G3–G4）、扩展与运维（G5–G7）。
- **优先级**：P0 = G1–G2；P1 = G4–G5；P2 = G3、G6；P3 = G7。
- **先做**：G1 与 G2 都不改协议、都能用单测钉住，且直接改善成本与吞吐。

---

## 1. 对标口径

- 只对标 harness：Agent 循环、工具协议、上下文、权限、规划、扩展、流式、评测。
- 产品功能清单迭代快，附录 B 的矩阵只作方向参考；WorkBuddy 公开资料有限，只按桌面型通用 Agent 形态泛化对比。
- 数据库域的等价能力（schema 探查、SQL 分类、事务、备份、证据核对）按「同层能力」参与对比，不按文件编辑类工具的形状要求。

---

## 2. 二次确认结果

> 本表是**动手前**对差距的逐条复核（「成立」＝当时的代码确实如此），不是现状清单。
> 每一条后来怎么落地的、与原方案差在哪，看 §4 与 §7；表内行号同样会随改动漂移，符号锚点见附录 A。

| # | 结论 | 复核证据 | 判定 |
|---|---|---|---|
| 1 | 工具串行执行 | `for (const call of calls)` 逐个 await，[runtime.ts:1023](../packages/core/src/agent/runtime.ts#L1023) | **成立** |
| 2 | 56 个工具 schema 按静态开关下发 | 按 `features.skills` / `features.mcp` / `allowMcp` / 设备白名单过滤，[agentHost.ts:800-811](../apps/gateway/src/agentHost.ts#L800)；无任务级裁剪；`toolGroups` 仅作展示分组，[toolGroups.ts:16-50](../packages/core/src/agent/toolGroups.ts#L16) | **成立**：有静态过滤，缺任务级分组 |
| 3 | Anthropic 无显式 prompt cache 断点 | 请求体只有 `system` 字符串与扁平 tools，[anthropic.ts:88-98](../packages/core/src/agent/providers/anthropic.ts#L88)；仅读取 usage 命中，[anthropic.ts:114-132](../packages/core/src/agent/providers/anthropic.ts#L114) | **成立** |
| 4 | 无用户自定义命令 | 内置 5 个意图（compare/diff/recon/fix/report），[commandIntents.ts:14-120](../apps/gateway/src/commandIntents.ts#L14)，外加 `/init`，[agentHost.ts:1471-1476](../apps/gateway/src/agentHost.ts#L1471) | **成立** |
| 5 | Skill 子进程与管道脚本隔离口径不一致 | Skill 继承 `process.env`，[skillRunner.ts:402-418](../apps/gateway/src/skillRunner.ts#L402)；管道脚本只留 `PATH`，[pipeline/script.ts:130](../apps/gateway/src/pipeline/script.ts#L130) | **成立**（复核新发现） |
| 6 | 默认步数 12 | 默认设置 `maxSteps: 12`，[types.ts:783](../packages/core/src/types.ts#L783)；意图回合最高 40，[agentHost.ts:1491](../apps/gateway/src/agentHost.ts#L1491) | **成立** |
| 7 | 领先项（压缩/审批/注入/证据/双向 MCP/bench） | 见 §3 锚点 | **成立** |

复核中另确认两条未列入差距的领先点：

- **模型兼容兜底**：XML 工具调用救援（[xmlTools.ts](../packages/core/src/agent/xmlTools.ts)）、`max_tokens` 截断后的自动续跑（[runtime.ts:856-908](../packages/core/src/agent/runtime.ts#L856)）、字节流停摆检测与瞬态重试（[runtime.ts:714-791](../packages/core/src/agent/runtime.ts#L714)）。
- **口径澄清**：模型写 SQL 前先问口径，答复后重写再执行（[runtime.ts:949-1008](../packages/core/src/agent/runtime.ts#L949)）。这是数据库域独有的环节。

---

## 3. 已领先能力与不回退约束

> 下表锚点同样是改造前的位置；本轮落地过程中这些都当作**硬约束**执行（新增能力一律复用既有通道），
> 以符号为准的位置见附录 A。「现有回归」列的用例名仍可直接跑。

新增能力必须复用既有通道；以下约束是改造的「护栏」。

| 能力 | 锚点 | 不可回退的约束 | 现有回归 |
|---|---|---|---|
| 上下文压缩 | [runtime.ts:629-705](../packages/core/src/agent/runtime.ts#L629)、[agentHost.ts:1819](../apps/gateway/src/agentHost.ts#L1819) | 写操作结果不被折叠；计划常驻 system；`fetch_result` 不二次取回；摘要失败退回机械版 | `packages/core/test/runtime.test.ts`、`apps/gateway/test/compaction-budget.test.ts` |
| 审批 | [runtime.ts:1063-1171](../packages/core/src/agent/runtime.ts#L1063)、[policy.ts:337-432](../packages/core/src/agent/policy.ts#L337) | 审批是唯一人工通道（预算/口径复用）；超时 5 分钟；注入可疑只会收紧 | `runtime-budget.test.ts`、`runtime-clarify.test.ts`、`agent-hardening.test.ts` |
| 注入防护 | [runtime.ts:1184-1191](../packages/core/src/agent/runtime.ts#L1184)、[injection.ts](../packages/core/src/agent/injection.ts) | 不可信结果先标 trust 再扫描；命中后本回合写操作强制人工 | `injection.test.ts` |
| 证据与核对 | [evidence.ts:13-45](../packages/core/src/agent/evidence.ts#L13) | 写后必须同对象只读核对；解析不出 SQL 就不产出证据 | `agent-analysis` 相关测试 |
| 结果回填 | [result.ts](../packages/core/src/agent/result.ts)、[runtime.ts:1195-1216](../packages/core/src/agent/runtime.ts#L1195) | 单条结果按字符预算装箱；截断给 `resultRef` 取回指针；`fetch_result` 结果不再给指针 | `packages/core/test/context.test.ts` |
| 事件语义 | [types.ts:400-476](../packages/core/src/agent/types.ts#L400) | `done.stop` 区分截断/步数/空响应；`text_delta` 与 `step_text` 分工不变 | `runtime-retry.test.ts` 等 |
| MCP 双向 | [apps/gateway/src/mcp.ts](../apps/gateway/src/mcp.ts)、[builtinMcp.ts](../packages/core/src/agent/builtinMcp.ts)、`packages/aidb-mcp` | 远程/机器人回合不得触达本地 MCP；MCP 写工具白名单不可放宽 | MCP 相关测试 |
| 离线评测 | [bench.ts:12-35](../packages/core/src/agent/bench.ts#L12) | 判定口径三端共用，界面与脚本不能各算一套 | `scripts/accuracy-bench.mjs` |

---

## 4. 差距清单与改造方案

> 各小节「证据」里的 `文件:行` 是 2026-12-04 动手**之前**的快照，代码落地后行号已漂移；
> 以符号名为准的位置与「本轮之后」的现状见附录 A。


每项统一结构：现象 → 证据 → 根因 → 影响 → 方案 → 验收 → 回归 → 风险。

### G1（P0）Anthropic prompt cache 断点

**现象**：system 与 56 个工具 schema 每步重发，直连 Anthropic 时无显式缓存断点，只统计命中。

**证据**：[anthropic.ts:88-98](../packages/core/src/agent/providers/anthropic.ts#L88) 的 body 只有 `system: req.system` 与扁平 tools；usage 侧已有 `cache_read_input_tokens` / `cache_creation_input_tokens` 读取，[anthropic.ts:114-132](../packages/core/src/agent/providers/anthropic.ts#L114)。

**根因**：Provider 把 system 当纯字符串、tools 当纯数组发送，没有 `cache_control` 块；OpenAI 系服务端自动缓存掩盖了问题。

**影响**：长 system + 大 schema 的每一轮都按未命中计费，延迟随 prefix 增长；与上下文压缩叠加时，缓存命中率进一步下降。

**方案**：

1. Provider 能力位 `promptCache?: 'anthropic' | 'auto' | 'none'`：官方 `api.anthropic.com` 默认 `anthropic`，兼容网关默认 `auto`（不发断点），可在设置中强制。
2. system 改为 block array，最后一块加 `{ type: 'ephemeral' }`；tools 最后一枚同样加断点（Anthropic 对 <1024 token 的前缀不缓存，忽略即可）。
3. 前缀稳定性：计划已放在 system 最末尾，[prompt.ts:562-567](../packages/core/src/agent/prompt.ts#L562)、[prompt.ts:651](../packages/core/src/agent/prompt.ts#L651)，保持不动；不要在 system 前部插入随步变化的内容。
4. 消息断点（可选）：只在上一条 `user` 文本块打一个断点，避免每步 assistant/tool 变化导致断点漂移。
5. 失败降级：400/422 且错误文本涉及 `cache_control` 时，本实例能力位降级为 `auto` 并重试一次；不进入普通瞬态重试（避免双倍计费）。

**验收**：

- 同会话从第 2 步起 `cache_read_input_tokens > 0`，且覆盖 system+tools 前缀的 80% 以上。
- 典型回合 `tokensIn` 下降 ≥30%（system 占比高的宽库场景）。
- 兼容网关关闭断点后请求体与原样一致，无回归。
- thinking / max_tokens 行为不变。

**回归**：新增 `packages/core/test/provider-anthropic-cache.test.ts`，mock fetch 断言：能力开 → body 含两个 `cache_control`；能力关 → 不含；400 降级只重试一次。

**风险**：部分反代不支持该字段。用能力位 + 显式开关兜底，不默认对未知网关开启。

---

### G2（P0）工具静态分组

**现象**：每回合向模型下发当前 feature 允许的全部工具 schema，默认即 56 个；没有按任务裁剪。

**证据**：[agentHost.ts:800-811](../apps/gateway/src/agentHost.ts#L800) 只按 `features.skills` / `features.mcp` / `allowMcp` / 设备白名单过滤；[runtime.ts:615](../packages/core/src/agent/runtime.ts#L615) 直接使用宿主传入的工具数组；[toolGroups.ts:1-15](../packages/core/src/agent/toolGroups.ts#L1) 明确「仅展示分组」。

**根因**：工具可见性只有布尔开关，没有「组」这个运行期维度。

**影响**：56 个工具 schema 常驻 11,195 tokens（实测见下）；小窗口模型有效历史被挤压；模型在 56 个工具里选错的概率上升。

**方案（落地口径）**：

- 新增 `packages/core/src/agent/toolScope.ts` 的 `scopeAgentTools()`，裁剪只依据**事实**：
  - 语言匹配：`run_sql`/`explain_sql` 要 `languages` 含 `sql`，`run_mql`/`run_cypher`/`run_aql`/`run_cql`/`run_redis`/`search_index` 各自要对应语言；
  - 能力位匹配：`write_line_protocol`(lineProtocolWrite)、`upsert_document`/`import_documents`/`delete_documents`(documentWrite)、`create_collection`/`delete_collection`(objectLifecycle)、`manage_index`(indexManage 或 ddl)、`create_table`/`alter_table`/`drop_object`(ddl 或 fieldAdd/objectLifecycle)、事务三件套(transactions)、`backup_database`(backup≠none)、`schema_diff`(structureSync)、`recon_data`/`transfer_data`(dataCompare)；
  - 只读姿态：去掉写与结构类入口，但保留 `run_sql`、`export_result`、Skill/记忆/MCP、`create_connection`（只读连接不该被藏掉「先建连接」这条既有流程）。
- **作用域取并集**：本机同时配了 MySQL 与 ES 时两个方言入口都保留（工具都带 `connectionId`，跨连接查询是合法用法）；拿不到引擎信息时不做引擎裁剪（只读姿态仍会摘掉写与结构入口）。设备回合的 engines 取它被授权的那批连接，不是本机全部。
- **每步重算**（`AgentRuntimeDeps.toolsOf`）：回合内 `create_connection` 新建了别的引擎，下一步就能看到对应入口。
- **目录即权限**：给了 `toolsOf` 之后，模型凭空写出被裁掉的工具名也不会执行（`TOOL_NOT_AVAILABLE`），杜绝「界面看不见但仍能跑」。
- 裁剪结果写进 system 的 `## Tool scope` 段并给出原因，模型据此向用户解释，而不是反复撞不存在的工具。
- 自定义命令可再叠一层 `groups` 白名单（docs/33 G6），同样只能收窄，`plan` 组强制保留。
- 生效门槛：先用 `promptTokensOf` 量出 tools 在 prompt 中的占比，超过 30% 再做；否则保持现状。
  **实测（2026-12-04）**：56 个工具 schema 合计 **11,195 tokens**。按引擎裁剪后——
  MySQL 44 个 / 8,580（−23%）、MongoDB 39 / 7,437（−34%）、Elasticsearch 39 / 7,383（−34%）、
  InfluxDB 32 / 5,973（−47%）、Neo4j 31 / 5,495（−51%）、Redis 30 / 5,332（−52%）。
  即窄能力连接上的回合直接省掉一半提示词占用，省下的都还给历史与结果。

**验收（按实现后的口径）**：

- 被裁掉的必须是当前连接**确实不支持**的工具：SQL 引擎不拿到 6 个方言入口与集合工具；Mongo/ES/向量库拿不到 `run_sql`、关系型 DDL 与备份/结构同步；InfluxDB 只留 `run_sql` + `write_line_protocol`。
- 常驻不变量：任何引擎/姿态组合下 `update_plan`、`memory_write`、`memory_search`、`fetch_result`、`inspect_schema`、`search_objects`、`list_connections`、`probe_engine`、`create_connection`、`get_query_history`、图表与体检类工具都必须在目录里。
- 只读姿态不放宽：写与结构类入口不出现在目录里；但 `run_sql`、`export_result`、Skill/记忆/MCP 这类非业务库写入不能被误藏。
- 回合内新建连接后，对应方言入口在**下一步**就可用（作用域每步重算）。
- bench 准确率不下降（§6 门槛）；`UNKNOWN_TOOL` 错误率不上升。

**回归**：`packages/core/test/tool-gating.test.ts`（各引擎裁剪、并集、无连接不裁、只读叠加、命令分组、常驻不变量、token 收益、runtime 的「目录即权限」）；`apps/gateway/test/user-command-settings.test.ts` 覆盖设置侧。

**风险**：藏工具会让模型「不知道有这能力」。因此三条防线：作用域只按事实（能力位/权限）裁、被裁工具写进 system 的 Tool scope 段说明原因、目录外工具的调用一律拒绝执行而不是静默放过。

---

### G3（P2，条件项）只读工具并行

**现象**：同一 step 返回多个 tool_call 时逐个执行。

**证据**：[runtime.ts:1023](../packages/core/src/agent/runtime.ts#L1023)。模型侧已支持一次返回多个 call（[runtime.ts:745-746](../packages/core/src/agent/runtime.ts#L745)）。

**根因**：循环内串行 await；没有工具并发元数据。

**影响**：多表探查、多连接体检的耗时是各查询之和；12 步预算很快烧完。

**方案**（默认关闭，按连接能力开启）：

1. 工具定义增加 `parallel: 'safe' | 'exclusive'`。`risk === 'read'` 且无会话状态的工具标 `safe`，其余 `exclusive`。
2. 只有「跨连接 + 无打开事务 + 全部 `safe` + 无审批需求」才并发，上限 4。
3. `connection` 的并发度交给连接管理器：默认 **同连接并发 1**，仅跨连接 / 跨库并行。驱动与连接池语义差异由 manager 统一，不臆测驱动可重入。
4. 事件：`tool_call` 按 calls 原顺序先发；`tool_result` 按完成顺序发；`messages` 回填严格按 calls 原顺序，满足 provider 对 tool 消息与 toolCalls 对齐的要求。
5. 取消：用组合 `AbortSignal`，任一失败/中止取消同组未完成调用。
6. 注入扫描逐条独立执行；命中后仍走「本回合写操作收紧」，与并行无关。

**验收**：

- 两个不同连接各 2s 的只读查询，总耗时 ≈2s 而非 4s。
- 同连接仍串行；存在打开事务时强制串行。
- abort 后无悬挂 promise，事件流完整收尾。
- tool 消息顺序与 calls 顺序逐条一致。

**回归**：`packages/core/test/runtime-parallel.test.ts`（ScriptedProvider 一次返回 3 个 read call；含事务/审批时退化串行）、网关并发集成测试。

**风险**：同名只读工具打爆小连接池 → 默认同连接 1，且并发上限 4；写操作永不并行。

---

### G4（P1）写操作预演与审批内联 diff

**现象**：审批单有 SQL、`impact`、`reason`（[types.ts:419](../packages/core/src/agent/types.ts#L419)），但没有结构化前后对比；用户只能凭 SQL 文本判断。

**证据**：[agentHost.ts:1298](../apps/gateway/src/agentHost.ts#L1298) 已有 `estimateImpact`，但载荷只有估算值，没有 diff。

**根因**：审批载荷面向「一行摘要」，没有面向「审阅」的结构。

**方案**（不新增权限模式，把预演放进现有审批）：

- 写操作审批前，由宿主生成 `preview` 并在审批卡折叠展示：
  - DDL：`{ kind: 'ddl', before: schemaSnippet, after: schemaSnippet, diff: unified }`，复用 `schema_diff` 的快照能力。
  - DML：`{ kind: 'dml', rows: { count, sample: before[] }, where }`，只在阈值内（行数、超时）做只读预演；超阈值只给估算并标注「估算」。
- 高危项（DROP/TRUNCATE/无 WHERE 的 DELETE）默认展开 diff；其余默认收起。
- 预演失败不阻塞审批，显示「无法预估」。

**验收**：

- DROP/ALTER 审批显示对象级 diff。
- UPDATE/DELETE 显示影响行数与样例行（阈值内）。
- 预演失败/超时不影响审批主流程。

**回归**：gateway 审批预览集成测试（DDL diff、DML 行数、超阈值降级）。

**风险**：大表 `COUNT`/采样慢且可能锁 → 阈值 + 超时 + 仅非只读调用；采样结果必须标注为估算。

---

### G5（P1）Skills 子进程隔离一致化

**现象**：Skill 子进程继承完整 `process.env`（[skillRunner.ts:402-418](../apps/gateway/src/skillRunner.ts#L402)），管道脚本只保留 `PATH`（[pipeline/script.ts:130](../apps/gateway/src/pipeline/script.ts#L130)）；Skill 缺声明式环境与网络约束。

**方案**：

- manifest 增加 `envAllowlist`、`network`（默认 false，仅文档约束，短期无法 OS 级强制）。
- skillRunner 改为 **env 白名单**（对齐 pipeline/script.ts）：只传 `PATH`、`SKILL_*`、显式 `manifest.secrets`；不再整体继承 `process.env`。
- 保留现有 30 分钟上限与进程树 kill（[skillWorker.ts:32](../apps/gateway/src/skillWorker.ts#L32)）。

**验收**：

- Skill 读不到宿主的 API key / token 等环境变量。
- secrets 仍按 manifest 显式注入。
- 超时与进程树 kill 回归通过。
- 管道脚本行为不变。

**回归**：Skill env 白名单单测 + 现有 skillRunner 超时测试。

**风险**：个别 Skill 依赖宿主 env → 迁移期在 manifest 里显式列出，启动时给出缺失告警。

---

### G6（P2）自定义命令 / 提示模板

**现象**：只有内置 5 个意图与 `/init`，用户无法定义自己的常用流程。

**证据**：[commandIntents.ts:14-120](../apps/gateway/src/commandIntents.ts#L14)；意图 instruction 已能进入 system 段，[agentHost.ts:1753-1754](../apps/gateway/src/agentHost.ts#L1753)。

**方案**：

- 用户 intent：`{ name, description, instruction, toolGroups, defaultMode, enabled }`，持久化在设置中。
- 与内置 `COMMAND_INTENTS` 合并；用户项不允许覆盖内置名；远程/设备默认禁用。
- 模板只能收窄工具组与模式，不能扩大；支持导入/导出。

**验收**：

- 注册后 `/name` 可用，instruction 进入 system 的 intent 段。
- 未注册命令被拒绝。
- 用户 intent 不能放宽风险策略（toolGroups / defaultMode 只能是子集）。

**回归**：gateway 命令解析与策略收窄测试。

**风险**：用户模板诱导越权 → 只允许收窄，不允许扩大。

---

### G7（P3）步数实验

**现象**：默认 12 步，意图回合最高 40（[agentHost.ts:1491](../apps/gateway/src/agentHost.ts#L1491)、[types.ts:783](../packages/core/src/types.ts#L783)）。

**复核结论**：意图回合的派生公式 `min(40, max(16, maxSteps × 2))` 在默认配置下**已经是 24 步**，报告 agent 同量级（`min(40, max(20, ×2))`）。所以「把报告/探查试到 24 步」这件事实际上线了；真正没被验证过的是**普通会话回合**要不要从 12 往上抬。

**方案（已实现为实验旋钮，不改默认值）**：

- 新增 `settings.agent.reportMaxSteps`（[types.ts](../packages/core/src/types.ts)）：填了就用它当意图回合与报告回合的步数上限，未填沿用派生公式。默认未设置 → 行为与改造前完全一致。
- bench 脚本加 `--max-steps` / `--intent-max-steps` 两个旗标（[scripts/accuracy-bench.mjs](../scripts/accuracy-bench.mjs)）：跑之前写设置，跑完**逐字段还原**（PUT 是浅合并，缺省字段会保留实验值，所以还原时显式写回 `null`）。
- 用法：
  ```
  npm run bench -- --connection local3306 --questions scripts/bench/questions.x.json --max-steps 24 --intent-max-steps 32
  ```

**验收**：同一 bench 集成功率提升 ≥5 个百分点且平均 token 增幅 ≤20%，才把 `maxSteps` 默认抬到 24；否则维持 12。判定所需的两项数据（成功率、平均 token）bench 已经在输出里给，无需另建口径。


---

## 5. 路线图

| 阶段 | 内容 | 依赖 | 预计 | 状态 |
|---|---|---|---|---|
| 0 | G1 + 缓存回归测试 + bench 基线 | 无 | 1–2 天 | 已完成 |
| 1 | G2 + G3（G3 默认关，只做开关与测试） | G2 无依赖；G3 可并行 | 3–5 天 | 已完成 |
| 2 | G4 + G5 | G4 复用 `estimateImpact`；G5 独立 | 3–5 天 | 已完成 |
| 3 | G6 + G7 | 无 | 按需 | G6 已完成；G7 交付旋钮与还原，结论待用真实模型跑 bench |

---

## 6. 验收与指标

**统一命令**：`npm run typecheck`、`npm run test`。测试框架 `node:test` + `node:assert/strict`。

**新增测试文件**：

- `packages/core/test/provider-anthropic-cache.test.ts`（G1）
- `packages/core/test/tool-gating.test.ts`（G2）
- `packages/core/test/runtime-parallel.test.ts`（G3）
- gateway 侧：审批预览、Skills env 白名单、自定义命令各一套集成测试（G4–G6）

**观测指标**（落到现有 metrics/审计，不新造口径）：

| 指标 | 用途 |
|---|---|
| system+tools token（每回合） | G1/G2 收益 |
| cache_read / cache_creation 比率 | G1 是否真命中 |
| 每回合工具数、`UNKNOWN_TOOL` 率 | G2 分组是否合理 |
| 只读调用并行节省时长 | G3 |
| 未验证结论占比 | 既有指标，防止新能力破坏核对 |
| bench 准确率 | 所有阶段的回归门槛 |

**矩阵**：每项都要过「桌面 / 移动 / 远程机器人 / 设备 Agent」四态；移动端只读与 ask 的既有约束不得放宽。

---

## 7. 落地状态（2026-12-04）

| 项 | 状态 | 主要落点 | 与原方案的差异 |
|---|---|---|---|
| G1 | 已实现 | [providers/anthropic.ts](../packages/core/src/agent/providers/anthropic.ts)（`buildAnthropicBody`、`resolveAnthropicCacheMode`、`isCacheControlRejection`）、[providers/index.ts](../packages/core/src/agent/providers/index.ts)、`AgentSettings.promptCache` | 能力位按端点域名自动判定（官方域发断点、兼容网关不发），400 拒字段时自动降级重发一次；设置项保留为高级覆盖，未做界面开关 |
| G2 | 已实现 | [agent/toolScope.ts](../packages/core/src/agent/toolScope.ts)、[agentHost.ts](../apps/gateway/src/agentHost.ts)（`visibleAgentTools` 带作用域、`resolveToolScope` 每步重取）、[runtime.ts](../packages/core/src/agent/runtime.ts)（`toolsOf` + 「目录即权限」） | 裁剪依据换成**引擎能力位 + 语言 + 只读姿态**（比按意图猜分组更可靠），并把作用域改成每步重算，回合内新建连接立刻可用；被裁掉的工具即使被模型凭空写出也不会执行 |
| G3 | 已实现 | [runtime.ts](../packages/core/src/agent/runtime.ts)（`planParallelStep` / `runParallelStep`）、`PARALLEL_SAFE_TOOLS`、`AgentSettings.parallelReads`（默认关，设置 → Agent 有开关） | 同连接并发度固定为 1（不改连接池），跨连接才并行；开事务、含写、含审批的调用一律整步退回串行。工具元数据用 `parallelSafe?: boolean` + 一份 `PARALLEL_SAFE_TOOLS` 白名单，而不是方案里的 `parallel: safe|exclusive` 枚举——只有一个布尔语义时枚举是给未来留的坑位；另外**只有回合被中止才取消同组未起跑的调用**，某个只读查询失败不牵连兄弟：部分结果对模型更有用，为一个表的拼写错误丢掉另外两个表的答案是负优化 |
| G4 | 已实现 | [agent/preview.ts](../packages/core/src/agent/preview.ts)（纯算：diff、结构推演、DML 拆解）、[approvalPreview.ts](../apps/gateway/src/approvalPreview.ts)（取数）、runtime 的 `previewApproval` 通道、`ApprovalPayload.notes` / `approval_required` 事件、桌面 `PreviewBlock`、移动 `ApprovalSheet` 摘要 | 不新增第五档权限模式；预演挂在既有审批里，默认开启（`settings.agent.approvalPreview`），谓词拆不出时只给上限并标注，绝不显示假数字。说明做成 `notes: string[]` 而非拼好的单句，界面逐条本地化——服务端拼成一句会让 20 个语言目录永远缺键。预演形状也比原方案收一档：只给 `diff` 行（`+`/`-`/上下文），不再并置 `before`/`after` 两段快照，也不单独回显 `where`——审批卡本来就显示完整 SQL，两段结构文本只会长得一样还多一倍 token |
| G5 | 已实现 | [skillRunner.ts](../apps/gateway/src/skillRunner.ts)（`SKILL_ENV_BASE`、`skillChildEnv`）、`SkillManifest.permissions.env`、`SkillRunInfo.warnings`、executor 摘要带提醒 | 与管道脚本口径对齐但保留运行必需变量（PATH/HOME/SystemRoot/TMP 等）；声明缺失的变量在 run 结果里显式告警 |
| G6 | 已实现 | [agent/userCommands.ts](../packages/core/src/agent/userCommands.ts)（校验/清洗/解析/权限收窄 + 导出导入 `serializeAgentCommands`/`parseAgentCommandsFile`/`mergeAgentCommands`）、[commandIntents.ts](../apps/gateway/src/commandIntents.ts)（自定义命令解析 + policy）、[routes/system.ts](../apps/gateway/src/routes/system.ts)（保存前清洗）、agentHost 应用 policy、桌面设置「自定义命令」段 + 斜杠菜单 + 导出/导入 | 命令只能收窄：工具分组取既有分组、权限只接受更严的 `ask`/`readonly`、内置命令名不可占用、设备回合不接受用户模板。导入按**逐条**校验：一条不合法只跳过它并给原因，不整包拒绝；单次上限 100 条，超出计入「丢弃」而不是静默截断 |
| G7 | 已实现（旋钮） | `AgentSettings.reportMaxSteps`、[scripts/accuracy-bench.mjs](../scripts/accuracy-bench.mjs) 的 `--max-steps` / `--intent-max-steps`（含还原） | 复核确认意图回合本来就已按公式跑到 24 步；因此只交付实验旋钮与还原，不改默认值，结论等 bench 数据 |

**回归覆盖**：

| 文件 | 钉住的行为 |
|---|---|
| `packages/core/test/provider-anthropic-cache.test.ts` | 能力位判定、断点形状（恰好三处）、400 降级只重发一次且后续不再尝试、带 thinking 时 max_tokens 抬升与断点共存、流式温度锁 1 |
| `packages/core/test/tool-gating.test.ts` | 各引擎的裁剪与常驻不变量、命令分组裁剪、runtime 的「目录即权限」 |
| `packages/core/test/runtime-parallel.test.ts` | 默认串行、跨连接并发、同连接串行、上限 4、乱序完成仍按调用顺序对齐、含写/审批/事务/`update_plan` 时退回串行、中止 |
| `packages/core/test/approval-preview.test.ts` | 列/索引行渲染、LCS diff、结构推演四种 alter、DML 谓词拆解（字面量与子查询）、按方言拼 SQL、runtime 预演接线与失败不阻塞、目标表拆解（别名/`AS`/库名前缀/多表认怂/SQL Server 中括号） |
| `packages/core/test/user-commands.test.ts` | 命令名校验、内置名不可覆盖、分组只认已知、权限只收紧、入库清洗、解析规则、导出件原样导回、坏条目逐条给原因、放宽权限/未知字段无效、条数上限、合并顺序 |
| `apps/gateway/test/agent-approval-preview.test.ts` | 数行+采样、失败不编数字、上限标注、大表跳过采样、insert 不查库、跨连接不冒充快照、拆不成单表时一条查询都不发、`shop.orders` 引用成真表 |
| `apps/gateway/test/skill-env.test.ts` | 凭据不进子进程、`permissions.env` 白名单与缺失告警、目录/密钥/entry.env 优先级 |
| `apps/gateway/test/builtin-mcp.test.ts`（追加用例） | 设备白名单与引擎作用域的叠加顺序：MySQL 设备拿不到 5 个方言入口、常驻项不误删、空 engines 只按姿态裁 |
| `apps/gateway/test/user-command-routing.test.ts` | 内置优先、自定义命令带出 policy 与 instruction、禁用/未注册不解析 |
| `apps/gateway/test/user-command-settings.test.ts` | 设置保存清洗命令、新开关可读回与不被顺带改掉、带命令的回合在真实宿主跑通、预演开关/只读连接/连接缺失时不出预演 |
| `apps/mobile/test/i18n.test.ts`（追加用例） | 预演短句在英文目录里可解析、中文环境原样返回 |
| `apps/desktop/test/store-approval.test.ts`（追加用例） | 预演随 SSE 事件落进当前弹窗与排队项、无预演时保持 undefined（界面不显示空壳） |

**落地下来的一个真 bug（回归时暴露）**：DML 目标正则的终止符原本写成 `\s+ORDER`，没有词边界——它会命中 `ORDERS` 的前缀。
于是 `DELETE t FROM orders t JOIN users u ON …` 被切成「目标表 = t」，预演会去数一张不存在或不相干的表的行数。
现在终止符是 `\s+WHERE\b|\s+USING\b|\s+ORDER\s+BY\b|\s+LIMIT\b`，并且新增 `normalizeDmlTable()`：剥别名（`orders o` / `orders AS o`）、
把 `shop.orders` 拆成段后用 `quoteQualified` 逐段引用（MySQL ``shop`.`orders``、SQL Server `[dbo].[orders]`），
多表/带 JOIN/含函数一律标 `countable: false`，宿主**一条预演查询都不发**，只给一句说明。
钉住它的用例：`packages/core/test/approval-preview.test.ts`（目标拆解）与 `apps/gateway/test/agent-approval-preview.test.ts`（不发查询、引用真表）。

**不回退约束的逐条核对**：§3 那八条按实现核过，不是口头保证。注入与信任标注、结果装箱/取回指针在串线与并发两条通道共用同一对函数（`deliverResult` / `modelContentFor`），并发通道只允许「只读 + 免审 + 无事务」的调用进入，任何写或需审批的调用整步退回串行；`fetch_result` 仍不发指针；计划段仍常驻 system 末尾（缓存断点因此才有效）；`snapshotBeforeWrite`、证据核对、MCP 的远程隔离与评测判定口径均未被本轮改动触碰。

**新增设置项**（都向后兼容，未设置时行为与改造前一致）：`agent.promptCache`、`agent.parallelReads`（默认关）、`agent.approvalPreview`（默认开）、`agent.reportMaxSteps`（默认未设置）、`commands`（自定义命令列表）、Skill manifest 的 `permissions.env`。

**可观测性**：runtime 回合结果新增 `parallelCalls`（本回合走并发通道的只读调用数），宿主按回合累计到指标 `aidb_agent_parallel_tool_calls_total`；缓存命中量沿用既有 `cacheHitTokens` / `cacheMissTokens` 口径，设置页与状态条不需要新算法。

**UI 与 e2e**：
- 设置 → Agent 增加「只读查询并发」「写操作预演」两个开关与「自定义命令」编辑段（`data-testid`：`settings-parallel-reads`、`settings-approval-preview`、`settings-commands`、`command-row-*`），命令段带导出/导入与内联结果行（`settings-commands-export`、`settings-commands-import`、`settings-commands-file`、`command-io-report`）。
- 核心返回的校验/导入错误一律改成**不带插值的整句**并过 `tr()`：带 id 的句子在 20 个语言包里对不上键，英文界面就会夹中文。字符上限这类数字由界面自己用带占位符的键给出。
- 设置 → MCP 与工具 的工具目录页加了一句说明：目录是全量，实际下发按引擎与权限裁剪。
- 审批卡在桌面端内联 `<details>` 预演区（破坏性操作默认展开），移动端审批 sheet 给一行摘要（行数/上限 + 原因）。
- **落地过程中修掉的两个「界面说的不是真话」**：
  1. 斜杠菜单的唤起正则原来只认字母（`^/[A-Za-z]*`），而命令名允许数字与连字符——`/e2eweekly` 打到数字之后菜单再也不出现。改成 `^/[A-Za-z][A-Za-z0-9-]*$`（并允许光秃秃的 `/`）。
  2. 审批卡的影响面写的是「预计影响 N 行」，但那个数来自**不带谓词的整表 `COUNT(*)`**（`estimateImpact`）。预演上线后同一张卡会出现「预计影响 3 行」+「预演 · 影响 2 行」两个数（截图里直接看得见）。措辞改成「表内约 N 行」，并且预演已经按同一条谓词数出准数时**不再并列整表行数**；e2e 钉住这一点（`G4 预演有准数时影响面不再并列整表行数`）。这条断言当场抓出第二个分支的错：行数被抑制后 `hasRows` 为假，影响面转而打印「预计影响行数无法预估」——明明下面就是准数。现在 `showUnestimable` 也要求 `!rowsSuppressed`。
- e2e 新增断言：`G4 DDL 审批单内联结构 diff`、`G4 INSERT 预演给出写入行数`、`G4 DELETE 预演给出行数并采样真实行`、`G4 预演有准数时影响面不再并列整表行数`、`G3/G4 设置项在位`、`G6 自定义命令落库并只带收窄策略`、`G6 斜杠菜单出现自定义命令`、`G6 命令段渲染导出/导入按钮`、`G6 导出件带 kind 与既有命令`、`G6 导入报告区分新增、覆盖与跳过`、`G6 导入落库且只带收窄策略`（导入用 `setInputFiles` 喂真实文件，走的是用户同一条路径）、`移动端审批卡显示预演摘要与行数`。
- 顺带修掉一条**早就过期**的断言：`mobile settings shows Bridge and Agent` 要求页面出现大写「BRIDGE」，但 12-03 移动界面重做后服务器区块标题是中文「服务器」（大写样式只作用于拉丁标签），HEAD 里这条断言已经不可能通过。改成断言当前真实的两块（`服务器` + `AGENT`），并把固定 700ms 等待换成条件等待。

**多语言**：新增界面文案已写入 `scripts/i18n/overrides-en.json` 与两端英文目录（en），**服务端生成的短句**（预演说明、Skill 环境变量缺失告警）也一并进了目录——这类文案由后端产出，界面必须逐条 `tr()` 才能本地化，否则英文界面里会夹着中文。

顺带修掉了一笔旧账：18 个非英文目录相对英文目录各缺 **922 条（桌面）+ 159 条（移动）**，是 10–12 月界面迭代累积下来的欠账——非英文构建里这 900 多条界面串一直在回落中文源文。补译没有走 `npm run i18n:translate`：那会把整份 locale 产物按 `Object.keys().sort()` 重排重写，把人工校订过的译文一起洗成机翻（实测一轮 +21,422/−3,283）。改为新增两个脚本：

- [scripts/i18n/net.mjs](../scripts/i18n/net.mjs)：把取词与校验原语（Google/Bing 双 provider、分片、品牌词保护、占位符校验、`applyWhitespace`/`normalizePunctuation`、按语言缓存）从 `translate.mjs` 抽出来共用，`translate.mjs` 452 行降到 172 行。
- [scripts/i18n/fill-missing.mjs](../scripts/i18n/fill-missing.mjs)：只补「英文目录有、目标语言目录缺」的键，按插入序追加、不动已有译文、不删多余键，写同一份 `data/cache-<locale>.json`，所以补过的词条下次全量重生成直接命中缓存。`--check` 只报缺口并在有缺口时退出码 1。

首轮补入 **19,457 条**（Google gtx 走 Clash 代理，未触发限流），随后随本轮界面文案一起补到 **19,889 条**；产物 diff 为 38 个文件 **+20,015 / −41**。41 条删除逐条对过：36 条是追加位置那一行补尾逗号（18 个桌面目录的末键是 `探测 {0}:{1} 的数据库类型`、18 个移动目录是 `；主题只保存在本机。`），另外 5 条在两份 en 目录（3 条 `\u201c` 孤儿键 + 2 条同末行）。复核口径：`node scripts/i18n/fill-missing.mjs --check` 输出「合计：缺口 0，补入 0」，且每个目录反向检查「本语言有、en 没有」的多余键仍保持 HEAD 原样（脚本只追加不删除，例如 zh-TW 的 41 条历史多余键未被触碰）。回落统计：181 条机翻不合格里只有 31 条真正退回英文/原句（多为正则模式串、文件名与品牌词），其余按语言脚本规则正常落位。

`--check` 已挂进 `verify:i18n` 末尾当**反漂移门禁**：以后新增界面串却没补语言目录，`npm run verify:i18n` / `verify:ci` 会直接失败并打印缺口清单，不再等到用户报「界面夹中文」。

**门禁实测（改动落地后整链重跑，不拿旧一轮的绿灯当本轮凭据）**：

- `npm run verify:ci` 全链 **VERIFY_EXIT=0**：test:workflows → verify:docs（411/411）→ verify:terms（0 处）→ verify:controls → verify:i18n（缺口 0）→ typecheck → core / gateway / desktop / mobile 等测试套件 → build → budget:d1。
- `npm run e2e` **528/528**，0 失败：含本轮新增的 12 条断言与改写后的移动端断言；截图写到跟踪目录之外（`AIDB_E2E_SCREENSHOT_DIR=.e2e-shots`）并在收尾后删除。
- 跑 e2e 时**不要并行任何负载**：同时开 bench 或第二个网关会造成假失败（本轮踩过一次，表现为两条与改动无关的超时）。断言要等条件，不要等固定时长。

### 7.1 界面侧的遗留观察

Skill 的 `permissions`（`fs` / `process` / `network` / `mcp` / 本轮新增的 `env`）目前只在 manifest 与运行摘要里体现，技能卡片（[SkillsTool.tsx](../apps/desktop/src/components/tools/SkillsTool.tsx)）一个都不显示。本轮没有顺手加：G5 的验收口径是「拿不到未声明的环境变量」，不是「界面交代清楚」，而且新增一块徽标需要设计口径与真机截图验证，不该在没有设计输入时先落代码。要做就单开一项：装了就该看得见它要什么。

### 7.2 四态矩阵核对（§6 要求的验收口径）

| 项 | 桌面 | 移动（配对设备） | 机器人 / 外部 WS / bench | 说明 |
|---|---|---|---|---|
| G1 缓存断点 | ✓ | ✓ | ✓ | 判定在 provider 内部（`buildAnthropicBody` + 域名能力位），与回合来源无关 |
| G2 工具作用域 | ✓ | ✓ | ✓ | 设备回合的 engines 取 `access.connectionIds`；管理端取本机全部连接（`resolveToolScope`，[agentHost.ts](../apps/gateway/src/agentHost.ts)） |
| G3 只读并发 | ✓（开关，默认关） | ✗ 恒关 | ✓（可开） | `restrictedDevice`（`access.scope === 'device'`）时 `parallelReads` 直接为假；开事务/含写/含审批整步退回串行 |
| G4 写操作预演 | ✓ 内联 diff + 行数 + 样例行 | ✓ 一行摘要（行数/上限 + 原因） | 不适用 | 机器人回合 `approval: 'none'`（[bots.ts:180](../apps/gateway/src/bots.ts#L180)、[192](../apps/gateway/src/bots.ts#L192)），写操作根本到不了审批，因此没有预演可显示——不是漏做，是这条通道不产生审批 |
| G5 Skill 环境白名单 | ✓ | ✓ | ✓ | 作用点在子进程创建处（`skillChildEnv`），与谁触发回合无关 |
| G6 自定义命令 | ✓ 设置段 + 斜杠菜单 + 导入导出 | ✓ 输入 `/name` 由服务端解析 | ✗ 明确不解析 | `userCommandsForTurn()` 对 `device` 与 `remote` 一律返回空集；模板是本机用户写的，不能被外来消息调度 |
| G7 步数旋钮 | ✓ 设置项 + bench 旗标 | ✓ 同一设置 | ✓ bench 使用 | 设置合并是逐字段还原，PUT 浅合并不会残留实验值 |

移动端「只读 / ask」的既有约束未被放宽：设备可见工具仍是 `DEVICE_AGENT_TOOLS ∩ 引擎作用域`，且 `assertPermissionMode` 与 `isDevicePermissionMode` 都未改动。



### 7.3 还需要接了真实模型才能取的数据

本机这套环境没有配置模型服务商（`/api/settings` 的 providers 为空、模型代理 :1994 未启动），下面三项的实现与离线回归都已就位，只剩量一次数：

| 项 | 要量什么 | 命令 | 判据 |
|---|---|---|---|
| G1 | 第二回合起的 `cache_read_input_tokens` | 桌面连续两轮提问，看设置页 token 明细与 `/api/metrics` 里的 `cacheHitTokens` | 首回合 `cache_creation` > 0、次回合 `cache_read` ≈ system+tools 规模 |
| G3 | 并发只读调用省下的墙钟时间 | 开「只读查询并发」，跑一条要查 3 个连接的对比问题，对比 `parallelCalls` 与回合时长 | `parallelCalls` > 0 且时长下降，无审批/事务误入并发 |
| G7 | 步数上限对准确率与 token 的**净收益**（旋钮与还原已实测：隔离网关上 `--max-steps 24 --intent-max-steps 32` 打印「步数实验：…（跑完还原为 maxSteps=12, reportMaxSteps=未设置）」并确实还原） | `npm run bench -- --connection <demo> --questions scripts/bench/questions.demo.json --max-steps <N> --intent-max-steps <M>` | 成功率 +≥5pp 且平均 token 增幅 ≤20%，否则维持默认 |

三项都不阻塞发布：G1 有 400 自动降级，G3 默认关，G7 不改默认值。

## 附录 A：核验锚点

二次确认时记下的证据位置。**行号会随改动漂移**，所以这里一律以「文件 · 符号」为准绳，行号只作当前快照参考；
最后一列写明本轮改造之后该处现状——当年「缺什么」的证据不会因落地而消失，读者要能看出哪些已被修掉。

| 编号 | 锚点（文件 · 符号） | 当初的结论 | 本轮之后 |
|---|---|---|---|
| A1 | core/src/agent/runtime.ts · `for (const call of calls)` | 工具串行执行 | 仍保留为默认通道；新增 `runParallelStep`（L739）只读并发，默认关 |
| A2 | gateway/src/agentHost.ts · `visibleAgentTools`（L809） | 工具只按静态开关过滤 | 其后叠加 `resolveToolScope`（L1776）的引擎/权限/命令分组作用域 |
| A3 | core/src/agent/providers/anthropic.ts · `buildAnthropicBody`（L131） | 无 `cache_control` | 已发三处断点（tools 末枚 / system 末块 / 消息尾部），被拒自动降级重发一次 |
| A4 | core/src/agent/providers/anthropic.ts · `cache_read_input_tokens`（L223） | 仅统计缓存命中 | 口径不变，新增 `promptCache` 覆盖位与 `cacheBroken` 状态 |
| A5 | core/src/agent/prompt.ts · `formatPlanForPrompt`（L562） | 计划常驻 system 末尾 | 不变（前缀稳定性正是缓存断点的前提） |
| A6 | core/src/types.ts · `maxSteps: 12`（L838） | 默认 12 步 | 默认未动；新增可选 `reportMaxSteps` 覆盖 |
| A7 | gateway/src/skillRunner.ts · `SKILL_ENV_BASE`（L20）/`skillChildEnv` | Skill 子进程继承整个 `process.env` | 改为固定基线 + `permissions.env` 白名单，缺失变量出 `warnings` |
| A8 | gateway/src/pipeline/script.ts · `const env = { PATH } `（L130） | 管道脚本仅留 PATH | 不变（本轮把它作为对齐参照） |
| A9 | gateway/src/commandIntents.ts · `COMMAND_INTENTS`（L16） | 只有内置意图 | 新增 `resolveTurnCommand`/`parseCommandIntent` 并入用户模板与 policy |
| A10 | gateway/src/agentHost.ts · `/init` 回合（L2299） | /init 是唯一用户可触发的固定流程 | 不变 |
| A11 | core/src/agent/evidence.ts · `QueryEvidence`（L13） | 结论要能被证据核对 | 不变（新能力不得削弱它） |
| A12 | core/src/agent/bench.ts · 判定内核（L12） | 评测判定离线可测 | 不变 |
| A13 | core/src/agent/runtime.ts · 口径澄清（L1164 起） | 回合内会问口径 | 不变 |
| A14 | core/src/agent/runtime.ts · `scanToolResultForInjection`（L661） | 工具结果注入会被标嫌疑并收紧本回合写权限 | 不变；并发通道逐条独立扫描 |
| A15 | core/src/agent/runtime.ts · `compactMessages`（L844） | 中途压缩 | 不变；`compactionAccount`（L426）负责汇总 |
| A16 | core/src/agent/runtime.ts · `requestApproval`（L574） | 审批与计划级授权 | 载荷新增 `preview`（预演） |
| A17 | core/src/agent/runtime.ts · `resultRef`（L680） | 结果回填与取回指针 | 不变 |
| A18 | core/src/agent/types.ts · `AgentEvent`（L431） | 回合事件语义 | `approval_required` 带上 `call.preview` |
| A19 | gateway/src/agentHost.ts · `estimateImpact`（L1309） | 影响面估算入口 | 保留；预演另走 `previewForApproval`，两者不互斥 |
| A20 | core/src/agent/types.ts · `ApprovalPayload`（L264） | 审批事件载荷 | 新增 `preview?: ApprovalPreview` |

## 附录 B：能力矩阵（方向参考，以各产品公开资料为准）

图例：● 强 / ◐ 部分 / ○ 无或未知 / ? 资料不足

| 能力 | AiDB | Claude Code | Codex CLI | Qoder | WorkBuddy |
|---|---|---|---|---|---|
| 多轮工具循环 | ● | ● | ● | ● | ? |
| 并行只读工具 | ○ | ● | ◐ | ◐ | ? |
| 自动上下文压缩 | ● | ● | ◐ | ● | ? |
| 截断结果可取回 | ● | ○ | ○ | ○ | ? |
| 审批分级 + 环境策略 | ● | ◐ | ◐ | ◐ | ? |
| 提示注入防护 | ● | ◐ | ◐ | ◐ | ? |
| 写后证据核对 | ● | ○ | ○ | ○ | ? |
| MCP 客户端 | ● | ● | ● | ● | ? |
| MCP 服务端 | ● | ○ | ? | ? | ? |
| Skills | ● | ● | ◐ | ● | ? |
| 自定义命令 | ○ | ● | ○ | ◐ | ? |
| Prompt cache 断点 | ○ | ● | ◐ | ◐ | ? |
| 离线评测内核 | ● | ○ | ○ | ◐ | ? |
