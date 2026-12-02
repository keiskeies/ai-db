# Agent 会话压缩规范（2026-12-01）

本文是「Agent 会话压缩到底压什么、按什么线压、压完怎么恢复」的落地规范，覆盖 10 处发现。所有 `file:line` 均为 2026-12-01 核对过的锚点，**修改前请重新确认**。

范围：`packages/core/src/agent/providers/profile.ts`（预算定义）、`packages/core/src/agent/prompt.ts`（估算与跨回合裁剪）、`packages/core/src/agent/runtime.ts`（回合内中途压缩）、`apps/gateway/src/agentHost.ts`（宿主回合装配与摘要）。

**本文不动的东西**：system prompt 的组装方式（每步重建、不进 `messages`）、工具定义的来源（`providerTools()` / `allowedTools` 静态白名单）、`serializeForModel` 的逐行装箱算法。前两者是「压缩压不到内置提示词与工具描述」的根因，属于既有正确设计，本文只补断言不改结构。

## 现状：三层压缩，全部无价值判定

| 层 | 位置 | 触发 | 动作 |
|---|---|---|---|
| L1 单条结果进窗前 | [runtime.ts:108](../packages/core/src/agent/runtime.ts#L108) | 每次序列化 | 逐行装箱到字符预算，尾部附续跑指引 |
| L2 跨回合历史裁剪 | [agentHost.ts:1385](../apps/gateway/src/agentHost.ts#L1385) → [prompt.ts:648](../packages/core/src/agent/prompt.ts#L648) | **无条件**，每回合都跑 | `out.shift()` 从头部丢最老消息 |
| L3 回合内中途压缩 | [runtime.ts:752](../packages/core/src/agent/runtime.ts#L752) → [runtime.ts:255](../packages/core/src/agent/runtime.ts#L255) | `contextTokens > midContextTokenBudget` | 成对删最老的 `assistant(toolCalls)+tool`，插一条 `[context trimmed]` 说明 |

L2/L3 都是纯丢弃。全库没有任何压缩提示词：唯一的两处文案是写死的 `[context trimmed]`（[runtime.ts:303](../packages/core/src/agent/runtime.ts#L303)）与给 UI 的播报（[runtime.ts:759](../packages/core/src/agent/runtime.ts#L759)）。会话摘要也不是摘要而是定长截断：`Q: slice(0,200) / A: slice(0,400)` 再 `slice(-6000)` 砍尾（[agentHost.ts:1774](../apps/gateway/src/agentHost.ts#L1774)）。

## 发现总览

| 编号 | 严重度 | 标题 | 依赖 |
|---|---|---|---|
| C1 | 高 | 两条压缩线语义分裂：中途压缩不读 `compactionThreshold`，且触发用真实 token、目标用估算 token；阈值 ≥86% 时两线倒挂 | 独立（先行） |
| C2 | 高 | plan 寄生在可折叠消息里：压缩后计划丢失，`[plan reminder]` 反向催促 | 独立 |
| C3 | 高 | 无取舍规则：口径、写操作、用户纠偏按时间顺序最先被丢 | 依赖 C6（先瘦身才知道谁真需要摘） |
| C4 | 中 | `PROMPT_RESERVE_TOKENS=8000` 未实测，宽库下高估历史预算 → 服务商硬报超限 | 独立 |
| C5 | 中 | 压缩无条件执行，随手打碎 prompt cache，无「不值得压」判定 | 独立 |
| C6 | 中 | 落库结果整块回灌：下回合一条宽表吃掉大半预算 | 独立 |
| C7 | 中 | 截断只给「重查」不给「取回」：`resultRef` 已存在但未接到压缩路径 | 依赖 C6 |
| C8 | 低 | 会话 `summary` 是定长截断，砍尾丢的是最早的结论 | 与 C3 共用摘要调用 |
| C9 | 低 | `slice(-24)` 硬窗口与 token 预算两套机制叠加，阈值调大无效 | 独立 |
| C10 | 低 | 压缩只以正文增量播报（复用 `text_delta`），UI 无从展示「丢了什么」 | 独立 |

验证基线：`npm run typecheck`、`npm run test`。压缩相关的回归落在 `packages/core/test/runtime.test.ts`（已有 `ScriptedProvider`，直接续用）与新增 `apps/gateway/test/compaction-budget.test.ts`，测试框架是 `node:test` + `node:assert/strict`。

---

## C1（高）两条压缩线语义分裂【先行】

### 现象与根因

设置页只有一个「上下文压缩阈值」（[SettingsModal.tsx:961-963](../apps/desktop/src/components/SettingsModal.tsx#L961)，1–100，文案「占模型上下文窗口的百分比，超过即压缩历史对话」），但代码里只有 L2 读它：

```
room   = window − maxOutput − 8000                            (profile.ts:129)
history = max(4000, min((room + 8000) × pct/100, room))       (profile.ts:120-125)
mid    = floor((window − maxOutput − 8000) × 0.9)             (profile.ts:196-202)
```

`midContextTokenBudget` 的入参只有 `(contextWindow, maxOutputTokens)`——百分比进不去，写死 0.9。三个调用点（[agentHost.ts:1529](../apps/gateway/src/agentHost.ts#L1529)、[reportAgent.ts:735](../apps/gateway/src/commands/reportAgent.ts#L735)、[skillWorker.ts:370](../apps/gateway/src/skillWorker.ts#L370)）都拿不到用户设置。

实际数值（默认 `maxOutputTokens = 32768`，[profile.ts:32](../packages/core/src/agent/providers/profile.ts#L32)）：

| 场景 | pct | 历史目标（估算，仅 messages） | 中途触发（真实 tokensIn，含 system+tools） |
|---|---|---|---|
| 默认 256K 窗口 | 70 | 160 563（61.2%） | 199 238（76.0%） |
| 200K 窗口 | 70 | 120 422（58.8%） | 147 628（72.1%） |
| 200K 窗口 | 80 | 137 625（67.2%） | 147 628（72.1%，**不变**） |
| 200K 窗口 | 90 | 154 828（75.6%） | 147 628 → **目标 > 触发，倒挂** |

三处偏差：
1. 百分比乘的是 `room + 8000` = 窗口−输出，不是裸窗口，所以 70% 实得 58.8%；
2. 中途线恒定不跟阈值；
3. 阈值 ≥86%（200K）/≥87%（256K）时，跨回合目标反超中途触发——历史还没长到允许值，中途压缩已经动手。

还有一处口径不一致：触发条件比较的是服务商回报的真实 `tokensIn`（含 system + 工具 schema，[runtime.ts:818](../packages/core/src/agent/runtime.ts#L818)），而 `compactMessages` 内部的 `total()` 是 `estimateMessageTokens` 只算 `messages`（[prompt.ts:636](../packages/core/src/agent/prompt.ts#L636)，CJK×1.3 + 其余/4）。同一个数左边用真值右边用估算，压完是否达标全靠估算准不准。

### 改造

保持「触发线 > 目标线」这个既有顺序（业界叫滞回，Cline 是 0.9 触发 / 0.7 目标），但两线同源：

```ts
// profile.ts：两条线都由 pct 派生，写死关系而不是写死绝对值
const TRIGGER_SHARE = 1.0;   // 阈值即触发线
const TARGET_SHARE  = 0.78;  // 压到触发线的 78%，保住滞回
export function midContextTokenBudget(contextWindow, maxOutputTokens, percent?): number
export function historyTokenBudget(agent, profile): number   // 签名不变，内部改用 TARGET_SHARE × 触发线
```

- 阈值语义在设置页文案里写清楚是「触发线」，并说明会压到约 `阈值 × 78%`。
- 中途压缩改判「估算 + 真实取较大者」：`Math.max(contextTokens, promptTokens + estimateMessagesTokens(messages))`，其中 `promptTokens` 见 C4。避免估算偏低时提前收尾。
- 三个调用点补传 `settings.agent.compactionThreshold`。

### 验收

新增表驱动单测，断言 `pct ∈ {10, 50, 70, 90, 100}` × `window ∈ {32K, 200K, 1M}` 下 `historyTokenBudget < midContextTokenBudget` **恒成立**——这条倒挂以后不能再出现。

## C2（高）plan 寄生在可折叠消息里【独立】

### 现象与根因

plan 的唯一载体是 `update_plan` 那对消息：结果 `data.items` 入 tool 消息（[runtime.ts:1121-1123](../packages/core/src/agent/runtime.ts#L1121)），每次更新再补一对。每步重建的 system prompt 装的是连接、权限模式、schema、口径、术语、示例（[prompt.ts:602-627](../packages/core/src/agent/prompt.ts#L602)），**不含 plan 与进度**。

于是 `compactMessages` 删掉最早那几对之后，模型只收到一句「有 N 段被折叠了」，计划条目已不可见；紧接着 [runtime.ts:1271](../packages/core/src/agent/runtime.ts#L1271) 的 `[plan reminder]` 还在命令它「用同一批条目更新计划」——模型只能凭空编一批，正是这条提示词自己警告的「do not replace the plan with a shorter one」。`/report` 这类意图步数上限放到 40（[agentHost.ts:1336](../apps/gateway/src/agentHost.ts#L1336)），中途必压，命中率不低。

### 改造

「有状态的东西不许寄生在可压缩载体里」。把 runtime 已持有的 `plan` 数组显式回灌进上下文，两处任选其一，建议后者（不占 `messages`、不受压缩影响、每步自动最新）：

- 每次压缩后把最新 plan 作为 `user` 消息重插在末尾；
- **`buildSystem` 增加 `plan` 入参**，在 system 段尾部渲染 `## Current plan`（条目原文 + 状态）。`plan` 已在 runtime 闭包里（[runtime.ts:518](../packages/core/src/agent/runtime.ts#L518)），传出去即可。

顺带把 C10 的结构化事件一起发（见下）。

## C3（高）引入取舍规则与交接式摘要【依赖 C6】

### 现象与根因

「最老 = 最不值得留」是当前的隐含假设，在问数场景经常是反的：

- 第 2 步定下的口径（分子分母、时间窗、过滤条件）在第 30 步被折叠，而末尾几步只依赖相邻步骤 → 模型按 `[truncated]` 指引重查，两个数字对不上；
- 贵的先丢：一条 `run_sql` 几百行整组删；`render_chart` 的 JSON 才几百 token 却因位置靠后一路留到底；
- 用户纠偏的那几句（「不要按自然月」「改成含税口径」）与已执行的写操作，都是最老但最致命的。

### 改造：先规则瘦身，再模型摘要

**第一层（免 LLM，先试）**：把要折叠的 tool 消息降级而不是删除——保留 `{ok, summary, meta}` + 该次调用的 SQL/工具名/关键入参，删 `data.rows`。工具名与 SQL 是「查过什么」的证据，留着模型就不会重查。信封形状已经是 `{ok, summary, error, meta, data}`（[runtime.ts:115-123](../packages/core/src/agent/runtime.ts#L115)），不需要新序列化代码。

**硬保留清单**（任何一层都不许丢）：`update_plan` 往返、`risk !== 'read'` 的调用与结果、`memory_write`、首末 user 消息。

**第二层（交接式摘要）**：仍超预算时，对将被丢弃的那批发一次一次性调用。入口复用既有 provider 直调模式（[dashboardCompose.ts:215-221](../apps/gateway/src/features/dashboardCompose.ts#L215)，`createProvider(settings.agent)` + `stream({tools: []})`）。

摘要里的**确定性事实由代码拼，不交给模型转述**（Cline 的 Files 节就是这么做的：代码从 `tool_use` 预提取，模型漏写就强制补上）：查过的表、跑过的 SQL、plan 条目与状态、已执行写操作——这些从落库 blocks 直接读得出来。模型只补自由判断部分。

提示词草案（字段清单硬编码，落在 `packages/core/src/agent/compaction.ts` 新文件）：

```
You are performing a CONTEXT CHECKPOINT COMPACTION. Write a handoff note for the
LLM that will resume this database-analysis session; it must continue without
re-asking anything already settled here.

Sections (use these exact headings, omit a section only if genuinely empty):
GOAL      — what the user asked for, in their words.
CALIBER   — every settled metric definition: numerator/denominator, filters,
            time range, currency/tax basis. Quote the definition, do not paraphrase numbers.
KEY FIGURES — each number with the SQL that produced it. Never state a number bare.
WRITES    — every write/DDL already executed (tool + target). The next LLM must not repeat them.
DEAD ENDS — approaches tried and rejected, with the reason.
OPEN      — what remains, as explicit next steps.

Rules:
- Name tables, columns and connections explicitly. Never say "the table" or "the query".
- Do NOT copy result rows or JSON into the note; a number belongs to KEY FIGURES with its SQL.
- Do not open or close with narrative ("In this conversation", "Finally"). It is a mid-conversation checkpoint.
- Keep under {budget} tokens. Prefer dropping DEAD ENDS prose over dropping any CALIBER or WRITES line.
```

- 摘要失败/超时/离线 provider → **回落第一层的机械结果**，恢复路径绝不再依赖一次 LLM 调用成功。`settings.agent.provider === 'local'` 直接停在第一层（与本地模型跳过能力目录的处理一致，[agentHost.ts:1580](../apps/gateway/src/agentHost.ts#L1580)）。
- 摘要结果替换 [runtime.ts:303](../packages/core/src/agent/runtime.ts#L303) 的写死文案，插在原位置。

## C4（中）8000 预留换实测【独立】

`PROMPT_RESERVE_TOKENS = 8000`（[profile.ts:15](../packages/core/src/agent/providers/profile.ts#L15)）是留给 system + 工具 schema 的固定额度，但它们实际是每步现拼的：schema 上限是 `room × 0.35`（[profile.ts:139](../packages/core/src/agent/providers/profile.ts#L139)）、能力目录约 1.4k token（[agentHost.ts:1580](../apps/gateway/src/agentHost.ts#L1580)）、30+ 工具的 JSON schema、再加 brief/口径/记忆/摘要。宽库下这一坨很容易超过 8000，历史预算被高估 → 压缩自认达标但请求仍顶穿窗口 → 服务商硬报 context 超限。

改造：每回合开始量一次 `estimateTokens(system) + tools JSON` 得 `promptTokens`，用它替代常量参与 `roomInWindow` / `modelResultCharBudget` / `midContextTokenBudget`；量不出来才回落 8000。`estimateMessagesTokens` 已有，无需新算法。

## C5（中）压缩要有「不值得压」判定【独立】

`compactMessages` 在头部第 2 位插入说明、第 1 位之后开始删（[runtime.ts:304](../packages/core/src/agent/runtime.ts#L304)、[runtime.ts:286](../packages/core/src/agent/runtime.ts#L286)）——前缀一改，prompt cache 整段作废。本项目状态条专门统计缓存命中（`cacheHitTokens`，[runtime.ts:819-823](../packages/core/src/agent/runtime.ts#L819)），而当前实现为省几个 token 也可能赔上一次全量重算。

改造：照搬 OpenHands 的 `minimum_progress`——预计回收不足 `MIN_COMPACT_PROGRESS`（取 0.10）时本次不压，等到值得压为止。回收量 = 压缩前估算 − 压缩后估算，与压缩前比值。这条同时抑制「压完立刻又越过触发线」的连压。

## C6（中）落库结果按当前预算重裁【独立】

同回合内工具结果按预算序列化过，但落库那份上限 256KB（[agentHost.ts:90](../apps/gateway/src/agentHost.ts#L90)），下一回合还原时 `toolResultContent` 直接 `JSON.stringify(result)` 整块回灌（[agentHost.ts:473](../apps/gateway/src/agentHost.ts#L473)）。一条宽表结果 ≈ 6 万+ 估算 token，因位置靠后反而活得最久，独占大半历史预算——这是「贵的先丢、便宜的留」里最便宜的漏洞。

改造：还原时按当前 `resultCharBudget` 复走一次 `serializeForModel` 的裁剪口径（core 导出一个可复用的裁剪函数，宿主与 runtime 共用，避免两套口径漂移）。

## C7（中）截断给「取回指针」，不只是「重查」【依赖 C6】

现在的续跑指引是「带 LIMIT/OFFSET 重新查一次」（[runtime.ts:82-84](../packages/core/src/agent/runtime.ts#L82)）——花一次查询，还可能因数据变动查出不同结果。`resultRef` 机制已经在写进模型可见内容里（[runtime.ts:1259-1266](../packages/core/src/agent/runtime.ts#L1259)，值 = call id），报告侧也已经按它反查 SQL（[reportRender.ts:599-621](../packages/core/src/commands/reportRender.ts#L599)），但压缩路径没接上，而且**没有按 id 取回的单条查询**：store 只有 `addToolRun`（[agent.ts:295](../apps/gateway/src/store/agent.ts#L295)）与整会话的 `listToolRuns`（[agent.ts:328](../apps/gateway/src/store/agent.ts#L328)），没有 `getToolRun(id)`。

改造：
1. store 补 `getToolRun(id)`（`tool_runs` 表按主键查，见 [db.ts:36-39](../apps/gateway/src/store/db.ts#L36)；注意 id 冲突时会加后缀写第二条，[agent.ts:313-316](../apps/gateway/src/store/agent.ts#L313)，按前缀匹配取最新一条）；
2. 新增只读工具 `fetch_result(callId)`，被降级/截断的结果里留指针：`resultRef=<id>，需要完整行调用 fetch_result`；
3. `pruneToolRuns` 上限 1000（[agent.ts:117](../apps/gateway/src/store/agent.ts#L117)）——取回是尽力而为，取不到时如实告知并回落到重查。

## C8（低）会话 summary 交给同一次摘要【与 C3 合并】

[agentHost.ts:1774-1775](../apps/gateway/src/agentHost.ts#L1774) 每回合把 `Q/A` 定长拼接后 `slice(-6000)` **砍尾**——尾部保留的是最近的，被切掉的是最早的，等于「会话越长、最初的目标丢得越干净」。它下一回合以 `## Earlier session summary` 进 system（[agentHost.ts:1576](../apps/gateway/src/agentHost.ts#L1576)）。

改造：复用 C3 的摘要调用产出滚动摘要（Codex/OpenHands 都是摘要再摘要的滚雪球），按 token 预算而不是字符数留白；GOAL 节不参与滚存淘汰。

## C9（低）24 条硬窗口与阈值取大【独立】

每回合只读最近 24 条落库消息（[agentHost.ts:1342](../apps/gateway/src/agentHost.ts#L1342)），早于此连进预算计算的机会都没有。于是把阈值从 70 调到 90 在大窗口模型上可能毫无变化——24 条先截断了。

改造：条数窗口由目标 token 反推出一个上界（例如按目标预算 ÷ 单条均值估算，再夹在 24–200），并在日志/UI 用量里显示真实生效原因（条数截断 or 预算截断）。

## C10（低）压缩要有结构化事件【独立】

压缩只借 `text_delta` 往正文里塞一行说明（[runtime.ts:757-760](../packages/core/src/agent/runtime.ts#L757)），用户看到的是一段混在答案里的方括号文字，不知道丢了哪几步、能不能拿回来。

改造：新增 `type: 'compacted'` 事件，携带 `{droppedCalls, keptFrom, recovered: boolean, trigger: 'mid'|'history'|'overflow', freedTokens}`，前端折叠成一行「上下文已压缩：折叠 N 步，口径与已执行写操作已保留」。落库到 blocks，重进会话仍能看见当时压过。

---

## 分期落地

| 期 | 内容 | 是否花 LLM 调用 | 发现 |
|---|---|---|---|
| ① | 阈值语义修对 + 预留实测 + 还原重裁 + 结构化事件 | 否 | C1 C4 C6 C10 |
| ② | 规则瘦身、硬保留清单、plan 回灌 system、`minimum_progress`、取回指针 | 否 | C2 C5 C7 + C3 第一层 |
| ③ | 交接式摘要（含失败回落）+ 会话 summary 改造 | 溢出时一次 | C3 第二层 C8 |
| ④ | 条数窗口自适应 + 用量口径显示 | 否 | C9 |

①② 是纯修复与免 LLM 降级，可以独立提交、独立回归，也是 ③ 的兜底路径——业界（Cline 的 `basic`、OpenHands 的 `hard_context_reset`）把纯确定性压缩定位为兜底档而非终点，② 不能当成 ③ 的替代品。

## 不变量（回归必须逐条断言）

1. `messages` 里永不出现 `role: 'system'`，工具定义永不进 `messages`（[openai.ts:52-53](../packages/core/src/agent/providers/openai.ts#L52) 拼在 `[0]`，[anthropic.ts:94](../packages/core/src/agent/providers/anthropic.ts#L94) 走独立字段）；
2. 压缩后不存在孤立 `tool` 消息（`withoutOrphanTools` [runtime.ts:307](../packages/core/src/agent/runtime.ts#L307) 与 `compactProviderHistory` [agentHost.ts:552](../apps/gateway/src/agentHost.ts#L552) 两条路径都要过）；
3. 压缩切点只落在「assistant(全部 toolCalls) + 其全部 tool 结果」的整组边界上；
4. 首条 user、末条 user、plan 往返、写操作往返、`memory_write` 必然存活于任何一层；
5. `historyTokenBudget < midContextTokenBudget` 对全体阈值/窗口组合成立；
6. 摘要调用失败 → 输出与第二层机械结果逐字节一致（即：摘要只是增强，不是必需）；
7. **口径一致**：一条预算在同一个算式里只能扣提示词一次。`contextLinesOf` 的两条线是**历史**口径（`room` 已扣提示词），runtime 的比较值是**总占用**（提示词 + 历史），所以宿主给 runtime 的两条线必须走 `contextLinesForModel`（把那份提示词加回来），还原层与摘要预算直接用历史口径。见「附录 A」。

## 附录 A：落地后的回归核查（2026-12-02）

落地后按「有没有引入新 bug / 流程逻辑问题 / 前端展示与操作问题」复查，查出并修掉 6 处后端/流程问题（A1–A6）。前端功能一项没有（`compacted` 事件的样式、store 分支、桌面步骤节点归属、手机端 `turnModel` 分支都在），只有一处措辞不准（A7）。

| # | 症状（用户看到的） | 根因 | 修法 |
|---|---|---|---|
| A1 | 聊到后半程「全忘了」，同一条 SQL 反复重跑 | runtime 把历史口径的目标线再减一次提示词 → 256K 窗口 + 10 万提示词时历史预算 = 1 token，一刀删光历史 | 宿主改喂 `contextLinesForModel`（总占用口径），runtime 只减一次 |
| A2 | 重进会话后最早那段历史直接不在 | 还原层是 A1 的镜像：`historyLines.target − promptCost` 双扣 | 直接用历史口径的 `target`，删掉多扣的那次 |
| A3 | 「窗口明明很空却条条结果都截断」 | `modelResultCharBudget` 把总占用的 `usedTokens` 减进已扣过提示词的 `room` | `room − (used − promptReserve)`，与 A1 同一个洞 |
| A4 | 模型反复 `fetch_result` 取同一份半截内容 | 降级把取回指针挂在 `fetch_result` 自己的结果上（三条路径都有） | `fetch_result` 这条不给指针，退回「带 LIMIT 重查」；工具描述与结果文案如实说「结果存档」 |
| A5 | 导入/写入做完后下一回合又导入一遍 | 还原层的写保护只认 `args.sql`，`import_csv` / `upsert_document` / `delete_documents` / `transfer_data` / `manage_pipeline` / `skill_write` 一律判「可丢」 | 用落库 `tool_call` block 上当时算好的 `risk`（`compactProviderHistory` 新增 `writeCallIds`） |
| A6 | 取回结果可能拿错调用（假数据当真话） | `getToolRun` 的前缀退让查询是 `LIKE`，模型给的 id 里 `%` / `_` 退化成通配符 | `ESCAPE '\'` + 转义 `\%_` |
| A7 | 压缩悬浮详情把两条线都写成「窗口」 | A1 之后 `trigger` 有两套口径：`layer:'history'` 是历史线、`layer:'mid'` 是总占用线，两者都不是「窗口」 | 文案改成「压缩线 {0} → 目标 {1}」 |

核查中一度给触发线加「≤ 窗口 − 输出」的上限，方向是错的：小窗口上地板（`MIN_TRIGGER_TOKENS`）本就要顶过这条线才压得动，加上限反而让最该压的那一档不再触发。地板的取值只保证「两条线不打架且压缩仍会动手」，不是承诺发得出去。

## 业界对照（择要，用于校准而非照抄）

| | 触发 | 分档 | 保留 | 恢复 |
|---|---|---|---|---|
| Claude Code | `autoCompactWindow` / 接近模型上限 | 先清工具输出，再 LLM 摘要 | 架构决策、未解 bug、实现细节 | 装回最近 5 个文件（单文件 5k token） |
| Codex CLI | 双阈值 + 可配计数口径（可只计上次压缩后新增） | 摘要 / token-budget 直换窗口两种模式 | 进度、决策、约束、next steps | pending mail 重插；有 pre/post-compact hook |
| OpenHands | 硬（token/显式）与软（条数）分层 | 压前 1/2 保后 1/2；`minimum_progress=0.1` | `TASK_TRACKING` 含 task ID 原文；工具循环原子性不变量 | `hard_context_reset` 逐条 ×0.8 截短重试 5 次 |
| Cline | 0.9 触发 → 0.7 目标 | 超 8k 字符卸载到外部缓存 → agentic 摘要 → basic 确定性截断兜底 | 最近 20k token 尾部、最新 user、不拆 tool 对 | 摘要强制附 Files 清单，缓存按 URI 取回 |
| Aider | `max_chat_history_tokens` 超限后台摘要 | 单档 | tail 保留一半预算，切点回退到 assistant 界 | — |

要点：触发线 > 目标线（滞回）、先零成本后花钱、摘要走固定字段且确定性部分由代码负责、压缩后存在独立恢复档、以及**没有一家只用机械裁剪**。
