# 30 · 歧义澄清：先问口径，再写 SQL（docs/28 C2）

> 目标：用户说「订单额」时不替用户静默选一个口径。先把候选摊开让人点，
> 选完继续**同一回合**，SQL 用所选字段，回答里注明口径；选过的口径会记住。

## 0. 结论先行

| 决定 | 理由 |
| --- | --- |
| 检测放在 **core 的纯函数**里，不靠模型自觉 | 要能被 e2e 稳定触发，也要能在离线演示模型上工作；「模型想起来才问」等于不问 |
| 澄清**不是工具**，是新的非工具事件对 `clarification_required` / `clarification_resolved` | 它不属于任何一次工具调用；伪装成工具会在工具卡片、审计、指标里留下一条假记录（C7 用伪工具走审批通道是有边界的：那里只有「继续/停止」两个答案） |
| 答复走**独立通道** `POST /agent/clarifications/:id`，不复用审批 | `ApprovalDecision` 只有 `allow|deny` + `once|session|always`，装不下「2–3 个候选 + 自由文本 + 是否记住」。把候选编码进 `scope` 是把枚举当字符串用，日后每次加口径都要猜编码 |
| 选定的口径写成 `AgentContextData.caliberNotes`，**同时**追加一条会话内 glossary | 云端模型听提示词，离线推理器只认字面匹配与术语展开（`expandTerms`）——两条通道都得喂，缺一边就是「换了模型口径就丢」 |
| 停的工具执行位置：**模型已给出调用、尚未执行之前** | 「澄清卡不打断已有工具执行」只有在这里能严格成立：此刻一个工具都还没起步 |

## 1. 数据模型（`packages/core/src/agent/clarify.ts`，新增）

```ts
/** 一个候选口径。column/table 是选了它之后 SQL 真正用的物理对象。 */
export interface ClarifyOption {
  id: string;            // 稳定 id：'col:<table>.<column>'，自由文本用 'free'
  label: string;         // 界面口径名，如「支付金额」
  detail: string;        // 一句解释：这列记的是什么
  sampleSql?: string;    // 示例 SQL（只读、一行，帮用户一眼看出差别）
  table?: string;
  column?: string;
}

export interface Clarification {
  id: string;
  kind: 'metric' | 'time' | 'status';
  term: string;          // 有歧义的说法，如「订单额」
  question: string;      // 「这里的『订单额』按哪个口径算？」
  options: ClarifyOption[];   // 2–3 个，超过 3 个截断（选项一多等于没问）
  allowFreeText: boolean;
}

export type ClarificationAnswer =
  | { kind: 'choice'; optionId: string; remember: boolean }
  | { kind: 'free_text'; text: string; remember: boolean }
  | { kind: 'cancel' };

/** 选定后进会话上下文的口径记录；离线与云端都据此收敛。 */
export interface CaliberNote {
  term: string;
  label: string;
  table?: string;
  column?: string;
  /** 从哪来的：本次选择 / 会话早先选过 / 术语词典召回。界面据此标来源。 */
  source: 'turn' | 'session' | 'memory';
}
```

`AgentContextData` 增加 `caliberNotes?: CaliberNote[]`。

## 2. 什么时候问（`detectAmbiguity`）

三个触发面来自 docs/28，逐条落到可判定的条件：

1. **`metric` 指标名多个定义**：术语词典里 ≥2 条记忆的 `title`/`synonyms` 命中问题 —— 同一说法有两个定义。
2. **`time` 时间字段多个候选**：问题带时间/趋势意图，主表有 ≥2 个时间列（`created_at`/`paid_at`/`pay_time`/`shipped_at`/`updated_at` …），且问题自己没点名其中任何一个。
3. **`status` 状态取值需业务解释**：问题带业务限定词（有效/正常/成功/完成/活跃/在售…），主表有状态列，且该列取值里 ≥2 个能对上这个限定词（「有效订单」= `paid` 还是 `paid`+`shipped`）。

不打扰的条件（比触发条件更重要，问多了功能就废了）：

- 已经定了：术语词典里只有一条命中（那就是既定口径），或会话上下文里已有同 `term` 的 `CaliberNote`；
- 用户登记的标准 SQL（`sqlExamples`）已经命中这个问题——它本身就带口径；
- 问题里直接写了物理列名（`paid_amount`），或者只有一个候选；
- 主表都定不下来（此时问口径没有意义，交给正常流程）；
- 本轮已经问过同一个 `term`（`clarifiedTerms`），或用户刚点过「取消」。

`detectAmbiguity` 是纯函数：输入问题 + 列信息 + 词典 + 已定口径，输出 `Clarification | undefined`。不猜不存在的数据——列注释缺失时 `detail` 用「列名本身」，不编业务解释。

## 3. 运行时（`packages/core/src/agent/runtime.ts`）

- `TurnDeps` 增加可选 `requestClarification?: (c: Clarification) => Promise<ClarificationAnswer>`；缺省（老宿主）时整条链路自动关闭，回合行为与今天一致。
- 回合开头把 `input.calibers`（会话已选/词典召回）灌进 `input.context.caliberNotes`，并把已定 `term` 记入 `clarifiedTerms` —— **新会话不再重复问，且答案里能说来源**。
- 位置：步内模型给出 `calls` 之后、`commitStep()` 执行之前。只在待执行调用是只读取数（`run_sql` / `render_chart` / `analyze_chart` 的 sql 参数）时检测；写操作不插入澄清（那是 C1 审批的地盘）。
- 流程：`emit clarification_required` → `await requestClarification` → `emit clarification_resolved`。
  - `choice`/`free_text`：写 `caliberNotes`（`source:'turn'`）、把 glossary 口径 push 进**同一个** `input.context.glossary` 数组对象（`buildSystem` 闭包按引用读，替换数组会丢），并向 `messages` 追加一条 `[系统] 口径…` 提示给云端模型；然后**照常执行**这条 SQL——此时它已带口径。
  - `cancel`：什么都不改，按模型原意执行。取消不是失败，界面不能留红色错误。
- 一次澄清不增加轮次：不新开会话、不改 `turnId`、不算新回合；`steps` 只在真正执行工具时自增。

## 4. 离线推理器（`providers/local.ts`）

两处必须改，缺一边就是「离线演示选了口径没用」：

1. `analyzeMessages` 取**最后一条** user 消息当问题，注入的 `[系统] 口径…` 会把真问题顶掉。改为：带 `[系统] ` 前缀的 user 消息不算「用户的问题」，问题取最近一条非注入消息，注入内容作为口径注记带上。
2. `caliberNotes` 优先于所有启发式：`measureOf`/`timeRef` 先看有没有钉死的 `table.column`，命中就直接用；`planConclusion` 末尾追加「口径：支付金额」（词典来源时写「口径：支付金额（术语词典）」）。

## 5. 传输与界面

- 网关：`ActiveTurn.pendingClarifications: Map<string, (a: ClarificationAnswer) => void>`；`POST /agent/clarifications/:id`（body `{optionId?, text?, remember?}`，取消 = 三个字段都不给）；ws `{type:'clarification', clarificationId, …}` 同步支持。`remember` 时 `store.createMemory(candidate, {connectionId, database, sessionId, messageId})` 写 glossary，来源字段真实回填。
- 桌面：`store.ts` 收 `clarification_required` → `live.clarification`；`resolveClarification(answer)` POST 后按 id 落定。卡片渲染在对话流里（`.clarify-card`，**不是** `.modal`，不弹遮罩、不发 toast），testid：`clarify-card` / `clarify-option-<id>` / `clarify-free` / `clarify-remember` / `clarify-submit` / `clarify-cancel`。选定后卡片保留为已答状态，写明「口径：X · 本会话内沿用」，来源是词典的写「来自术语词典」。
- 移动端：`turnModel.applyAgentEvent` 加两个 case，`ApprovalSheet` 之外新增 `ClarificationSheet`（选项 + 自由输入 + 取消），`bridge.ts` 加 `resolveClarification`。

## 6. 验收对照

| docs/28 C2 验收 | 落点 |
| --- | --- |
| ① 含歧义的问题先出澄清卡，不直接执行 SQL | 停在执行之前；e2e 断言澄清卡出现时工具卡片数没变 |
| ② SQL 用所选字段，回答注明「口径：支付金额」 | `caliberNotes` 钉列 + 离线结论追加口径行；e2e 断言 SQL 文本含所选列且答案含「口径：」 |
| ③ 不打断已有工具执行；可取消回到自由输入 | 停在执行前；`cancel` 不改上下文照常执行；自由输入框就在卡里 |
| ④ 澄清选择可被记忆，新会话召回并说明来源 | `remember` → glossary（带 sourceSession/sourceMessage）；新会话召回后不再问，答案标「术语词典」 |

## 7. 红线

- 不编候选：列不存在、注释缺失、取值枚举拿不到 → 不问，不填假选项。
- 不采集内容：澄清与口径记忆只存术语名与列名，不存查询结果；度量事件不含 SQL 原文。
- 记忆来源必须真实：`sourceSession`/`sourceMessage` 只在确实知道时写；未知就留空，界面显示「手动登记」。
- 问 ≤3 个候选；同会话同 `term` 只问一次。
