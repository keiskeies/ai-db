# 审批策略与计划级、交互设计（docs/28 C1 第 4–6 项）

> 关联：docs/28-product-ux-optimization-plan.md §6 C1。实现目标 = docs/28 验收框
> 613–617 的第 4–6 项（第 1–3 项已落地）。
>
> 状态：设计稿（实现前评审）。

## 1. 目标

在已有「审批影响面」（estimatedRows / objects / backup / reversible，第 1–3 项）之上，
补齐 C1 方案的第 4、5、6 项，让审批从「单条确认」进化为「可放权的计划级 + 按环境策略」，
同时用疲劳提示降低高频点击。

## 2. 现状锚点（已核实）

- 审批载荷 `ApprovalImpact` 已含 `planStep`（packages/core/src/agent/types.ts:186-199）。
- 权限判定 `evaluatePermission(risk, ctx, call, opts)` 在 packages/core/src/agent/policy.ts:313-372：
  - `mode`（ask/auto/full/readonly）作为「会话姿态」；
  - `connectionReadonly` 直接在 read 之后、任何放权之前 `deny`（313-372）；
  - `risk==='destructive' && environment==='prod' && mode!=='full'` → ask（358）；
  - `sessionAllowed` / `alwaysAllowed` 是跨回合签名白名单（352）。
- 运行时审批循环在 packages/core/src/agent/runtime.ts:1136-1179：先 `evaluatePermission`，
  `deny` 短路；`ask` 则发 `approval_required` → `requestApproval` → 按 scope 记录。
- 会话 round 的 `environment` 来自连接的 `conn.environment ?? 'dev'`（agentHost.ts:1638），
  `connectionReadonly` 来自 `conn.readonly`（1639）。
- 设置现状：`settings.agent.*` 已有多模型、token 预算等（apps/gateway/src/store/settings.ts）；
  没有「按环境策略」的字段。
- 桌面审批弹窗已渲染影响面（AgentPanel.tsx:3100-3185，`ImpactBlock` 3112-3140）。

## 3. 设计

### 3.1 数据模型：环境策略（第 5 项）

在 `packages/core/src/agent/types.ts` 增加：

```ts
/** 按环境（连接分组）的写操作放权档。只做收窄，永不放宽只读连接。 */
export interface EnvironmentPolicy {
  /** dev：CREATE/ALTER/INDEX 自动放行；DELETE/TRUNCATE 询问。 */
  dev: { autoApproveDdl: boolean; askForDelete: boolean };
  /** staging：写操作询问；破坏性必须确认。 */
  staging: { askAllWrites: boolean; destructiveRequiresConfirm: boolean };
  /** prod：所有写操作询问；破坏性强制确认 + 备份。 */
  prod: { askAllWrites: boolean; destructiveRequiresConfirm: boolean };
}
```

- 该配置挂在网关设置（`settings.agent.environmentPolicy`），桌面「设置 → Agent → 审批策略」
  编辑三套预设（默认值即方案里的 dev/staging/prod 语义）。策略变更写审计事件
  `settings_updated`（沿用现有设置审计）。
- 只读连接（`connectionReadonly === true`）不读策略：`evaluatePermission` 在
  `risk!=='read' && connectionReadonly` 处已 deny，策略只在其后生效，天然不会放宽。

### 3.2 权限判定接入（第 5 项）

`PermissionContext` 增加可选字段 `policy?: EnvironmentPolicy`（policy.ts:10-20）。

`evaluatePermission` 在 `mode` 与 `sessionAllowed/alwaysAllowed` 之前应用策略收窄：

- `dev.policy`：
  - `autoApproveDdl=false` 时，`risk==='ddl'` 从「auto 自动放行」改为 ask；
  - `askForDelete=true` 时，`risk==='write' && call 是 DELETE/TRUNCATE` 即使 auto 也 ask。
- `staging.policy`：`askAllWrites=true` → auto 只放行 read，写/destructive 一律 ask；
  `destructiveRequiresConfirm=true` → destructive 永远 ask（覆盖 full 的免审，除非 prod 规则更高）。
- `prod.policy`：同 staging，且 `destructiveRequiresConfirm` 恒 true；策略不允许把 prod 放全。
- 策略只做**从 ask 到更强**（保持或提升 ask），不做放宽。把「策略要求确认」这一来源
  放进审批载荷的 `reason`（例如「prod 策略要求确认」），弹窗据此显示来源。
- `full` 模式与策略的关系：策略高于姿态；prod 的 destructive 在 full 下仍 ask
  （与现状「prod + destructive + mode!==full → ask」相比，策略让 full 也受 prod 约束，
   对齐 10.4 安全边界「prod 环境的写操作在 auto 模式下仍要求审批」）。
- 策略变更、命中策略的审批都写审计。

### 3.3 计划级审批（第 4 项）

- 事件模型：`approval_required` 载荷投影不变，新增可选 `plan?: { index: number; total: number; steps: Array<{ tool: string; risk: Risk; summary: string; destructive: boolean }> }`。
  - 语义：只有当某一步开始前，同一回合的**已出现写/破坏性调用**（含本步）≥ 3 时，
    runtime 在该步骤的审批中附带整个计划的摘要。不是回合开始前的独立「计划确认」
    （模型计划可能与实际调用不一致），而是「第 N 次写可选地附带计划视图」。
  - `planStep`（types.ts:198）已挂进 `ApprovalPayload.impact`，弹窗可展示「本计划还有 N 处写」。
- 交互：
  - 弹窗顶部显示计划摘要 chip（工具、风险、对象、影响面摘要）。
  - 提供「批准本计划中的非破坏性步骤」按钮，仅为**本次 `planId`** 临时放权；
    `planId` 不进入 `always`。破坏性步骤仍需逐条确认（落在 runtime 的 `deny`/`ask`）。
- runtime 实现：维护 `writtenThisTurn: Array<{sig, risk}>`；当
  `writtenThisTurn.filter(risk!=='read').length` 在本次审批前 ≥ 3，
  把计划摘要放进 `approval_required` 事件与 `ApprovalPayload`。
- planId 的临时集合 `planAllowed: Set<planId>` 在回合结束随其他集合一起清理。

### 3.4 审批疲劳提示（第 6 项）

- runtime 维护 `approvalsThisTurn` 计数。达到 5 后，事件流额外发一条
  `approval_fatigue`（或复用 `approval_required` 附 `fatigued: true`）。
- 桌面在状态条给出非阻塞提示：「本轮已确认 5 次，可考虑切换为自动模式或调整策略」，
  附「去调整策略」链接 → 打开设置 → Agent → 审批策略。
- 只提示，不强制切换。

## 4. 验收框映射

| docs/28 验收框 | 实现覆盖 |
|---|---|
| 613 影响行数 / 无法预估 | 已落地（第 1–3 项） |
| 614 备份状态与回滚 | 已落地 |
| 615 计划含 ≥3 写出现计划摘要；非破坏性批量批准后破坏性仍需单独确认 | 3.3 |
| 616 prod 写操作在 auto 下仍审批；只读连接不可被策略放宽 | 3.2（+现有 readonly deny） |
| 617 审批驳回率进指标仪表板；连续高批准率产品侧可见 | 已落地：`resolveApproval` 每次决断都写 `aidb_agent_approvals_total{decision,scope}` 与总数计数（agentHost.ts），`/health/metrics` 可直接算驳回率；遥测事件同样带 `decision/scope` |

## 5. 边界与未决

- 审批驳回率计数落在 `aidb_agent_approvals_total`（新增，agentHost.ts resolveApproval）；聚合 UI
  （连续高批准率提示）为后续项，docs/28 勾选处注明「计数进指标，聚合 UI 后续」。
- 影响面预估：写/破坏性操作估不出行数时，审批单新增「预计影响行数无法预估」行（ImpactBlock），
  与「涉及对象 / 备份 / 回滚」并列——估不出来就明说，不填假数字。
- CLI/MCP 的非交互写仍默认拒绝（写操作要求显式 `--allow-write`，且策略同样适用）。
- 影响面预估已有 2s 超时；计划摘要不额外放大审批延迟。

## 6. 测试

- core：`evaluatePermission` 策略单测（dev/staging/prod × read/write/destructive/ddl ×
  mode × readonly）、策略不放宽只读、prod 在 auto/full 下 destructive 仍 ask。
- runtime：计划级摘要出现条件、非破坏性批量批准后破坏性仍问、疲劳计数。
- gateway：策略持久化/审计、`/agent/approvals` 载荷带 plan/fatigued、`resolveApproval` 透传 planId。
- e2e：审批弹窗出现计划摘要与「批准非破坏性」；prod + auto 写仍弹；疲劳提示出现。
