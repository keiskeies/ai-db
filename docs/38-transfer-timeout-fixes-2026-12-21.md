# 数据传输可靠性修复计划（2026-12-21 超时与故障隐患排查产出）

> 关联：[性能与挂起隐患修复计划](./24-perf-fixes-2026-11-17.md)（本文沿用其 WP 划分与「独占文件」纪律）· [数据与 API](./05-data-and-api.md) · [能力契约](./16-capability-contract.md) · [架构分层](./25-architecture-refactor-2026-11-20.md)

本文档是「数据传输功能很容易出现超时或者各种问题」专项排查的落地修复计划。所有 `file:line` 为 2026-12-21 排查时点锚点，**修改前请重新确认**。

根因一句话：**传输链路是全站唯一不给驱动传 `timeoutMs` 的批量任务路径**，于是每条 SQL 都回落到交互查询的 15~30s 缺省；叠加「只有 MySQL 有真流式读取」「截断标记被忽略」「前端超时接错常量」三个缺陷，形成用户侧的「容易超时 + 各种莫名其妙」。

修复按 5 个工作包（WP1–WP5）落地，**每个工作包独占一组文件，禁止越界修改**；跨包接口以「契约」小节为准。每个编号（T1–T16）给出锚点、改法、验收与测试。

## 发现总览

| 编号 | 严重度 | 标题 | 工作包 |
|---|---|---|---|
| T1 | 高 | transfer 全链路不传 timeoutMs，每条 SQL 仅 30s（mssql 30s / Oracle 无上限） | WP1 |
| T2 | 高 | Oracle 驱动省略 timeoutMs 时 callTimeout=0（永不超时，可无限挂起） | WP1 |
| T3 | 中 | withQueryTimeout 超时不取消工作本身，无 onTimeout 的驱动逐批泄漏在途语句 | WP1 |
| T4 | 高 | iterateRows 仅 MySQL 实现：其余引擎整表进堆且撞 30s 总时长看门狗 | WP2 |
| T5 | 高 | 非流式读取忽略 truncated/64MB 字节截断 → 报告「成功」但静默少数据 | WP2 |
| T6 | 中 | limit 被 Math.min(100000) 静默夹逼；字节截断不点亮「上限」提示 | WP2 |
| T7 | 中 | /transfer/stream 裸 res.write 绕过 sseWrite 背压护栏（1MB destroy） | WP3 |
| T8 | 低 | 心跳 15s 与前端 600s 静默判定失衡（心跳保持 15s，前端接线见 T10） | WP3 |
| T9 | 高 | api.transfer() 漏传超时 → 30s 默认；TRANSFER_REQUEST_TIMEOUT_MS(300s) 定义未用；DataCompareTool「替换同步」不可取消且前端超时后后台仍在写 | WP4 |
| T10 | 中 | streamTransfer 只配 byteIdle 600s，不配已实现的 eventIdleMs（双层看门狗只接了一半） | WP4 |
| T11 | 中 | readSseStream 对 JSON.parse 失败静默吞帧，丢 done/table-done 后状态机永远「进行中」 | WP4 |
| T12 | 低 | 切源库自动勾选前 3 张表易误传；取消后无「等待当前批/回滚」过渡态 | WP4 |
| T13 | 中 | 事务内取消只标记不生效，当前批跑完才停；取消反馈延迟数十秒 | WP5 |
| T14 | 中 | 非事务取消整池 destroy+close，误伤同连接上的其它会话查询 | WP5 |
| T15 | 中 | 单表失败后逐表硬试：连接已死时 50 张表空转数十分钟 | WP5 |
| T16 | 低 | 传输钉住连接（mysql 5 / pg 3 / mssql 3），同连接其它 UI 操作 10s 排队超时报 POOL_TIMEOUT | WP5 |

低危性能项随手修（不单列 WP，标注在对应 T 内）：每格 `columns.indexOf` 的 O(n²)（T1 内）、空串类型归一正则不含 clob（T1 内）、每建一表全量重刷目标端 schema（T15 内）、审计不含每表截断标记（T5 内）。

## 验证基线与通用约束

- 每包改动后：`npm run typecheck` + 受影响 workspace 单测（如 `node --import tsx --test apps/gateway/test/transfer-reconcile-compare.test.ts`）。
- WP4 动 `packages/client` 后必须跑 client 侧测试并在 desktop 测试 allowlist（`apps/desktop/package.json` 的 `test` 脚本是显式清单，**新测试文件必须手动加入才会执行**）。
- 动 `packages/core`（含 capabilities JSON）后跑 `npm run verify:docs`（411 项契约检查）与 `npm run build:core`。
- 新增用户可见中文串后跑 `npm run i18n:extract`；术语遵守 [docs/29](./29-glossary.md)（AI 助手、数据传输等）。
- **不新增 npm 依赖**（PG 流式不加 pg-query-stream，理由见 T4）；不 git commit；保持 API 兼容；注释中文、只写非显然的 WHY。

## 超时数值设计（现状 → 目标）

| 链路参数 | 现状 | 目标 | 依据 |
|---|---|---|---|
| 单批 INSERT（200 行） | 省略 → 驱动缺省 30s（mssql 池级 30s；Oracle 0=∞） | `TRANSFER_BATCH_TIMEOUT_MS = 120_000` | 大字段/触发器/索引维护场景 200 行可合法超 30s；120s 与 EXPORT 同量级 |
| DDL / DELETE（replace） | 同上 | `TRANSFER_STATEMENT_TIMEOUT_MS = 300_000` | 大表 DELETE 与含索引建表合法地慢 |
| 整表读取（非流式退化路径） | 省略 → 30s 总时长 | 30s **逐行空闲** 语义（见 T4）；不可得时 `TRANSFER_READ_TIMEOUT_MS = 600_000` 总时长 | 与 mysql.ts:507 注释「全保真读取不能用总时长看门狗」对齐 |
| 前端非流式 fetch | 30s（DEFAULT） | 300s（已有常量 TRANSFER_REQUEST_TIMEOUT_MS） | 常量注释本就声明给传输用 |
| 前端 SSE 事件静默 | 未启用 eventIdleMs | 45s（=3×心跳，快速暴露网关事件循环卡死） | packages/client 已实现双层看门狗，只欠接线 |
| 前端 SSE 字节静默 | 600s | 600s 保持 | 只兜半开连接，交给事件层做灵敏度 |
| 网关心跳 | 15s | 15s 保持 | 与 45s eventIdle 匹配 |
| 池排队 | 10s | 10s 保持（改错误 hint，见 T16） | 排队 10s 拿不到连接已足够说明挤兑 |

常量落点：`apps/gateway/src/features/transfer.ts` 顶部导出（与 `insertBatchSize` 同区），**不进 manager.ts 的通用超时常量区**——它们是传输语义，不是全局缺省。

---

## 跨包契约（先冻结，再动工）

1. **超时常量**（WP1 导出，WP2/WP5 引用）：`TRANSFER_BATCH_TIMEOUT_MS`、`TRANSFER_STATEMENT_TIMEOUT_MS`、`TRANSFER_READ_TIMEOUT_MS`。语义 = 传给 `QueryOptions.timeoutMs`，由各驱动既有的看门狗消费，**不引入新超时机制**。
2. **截断语义**（WP2 定义，WP4 消费）：`TransferEvent.table-done` 与 `TransferTableResult` 增补可选字段 `truncatedBy?: 'rows' | 'bytes' | null`；`limitReached` 保持现名但语义修正为「行数上限」，字节截断由 `truncatedBy === 'bytes'` 表达。旧客户端读不到新字段时退回现行为，向后兼容。
3. **SSE 写入**（WP3）：transfer 流内所有 `res.write` 一律换成 `routes/shared.ts` 的 `sseWrite()`；被 destroy 后依赖既有 `close` → `requestExecution` → `cancelExecution` 链路收尾，**不新增清理路径**。
4. **前端超时注入**（WP4）：`api.transfer` 第三参传 `TRANSFER_REQUEST_TIMEOUT_MS`，并新增可选 `signal` 参数透传 fetch；`streamTransfer` 的 `readSse` 增传 `eventIdleMs: 45_000`。
5. 事件字段与 API 语义变化同步 [docs/05](./05-data-and-api.md)（§4.1 流式事件）；能力契约若为 `limit` 增加 `max`，同步 [docs/16](./16-capability-contract.md) 的 transfer 小节。

---

## WP1 执行层超时语义（独占 `apps/gateway/src/features/transfer.ts` 写入路径 + `apps/gateway/src/drivers/oracle.ts` + `apps/gateway/src/drivers/timeout.ts`）

### T1 传输链路显式传超时（高）
锚点：`features/transfer.ts:163-170`（`runOpts()` 无 timeoutMs）、`:219`（DDL）、`:321`（DELETE）、`:336`/`:410`（IDENTITY_INSERT）、`:368`（runParams 批写）。
- `runOpts()` 默认合入 `timeoutMs: TRANSFER_BATCH_TIMEOUT_MS`；DDL/DELETE/IDENTITY_INSERT 调用点覆盖为 `TRANSFER_STATEMENT_TIMEOUT_MS`。
- 消费方核对（全驱动既有看门狗自动生效，逐个确认语义）：mysql `streamCollect` 看门狗 mysql.ts:123（事务内不销毁连接，靠 innodb_lock_wait_timeout，保持）；pg runOnClient postgres.ts:381（SET statement_timeout 会带上大值——**注意**：事务里用 SET LOCAL，超时值放大到 300s 后锁等待语义不变，锁等待由会话级配置控制，勿混淆）；mssql sqlserver.ts:214 显式覆盖 requestTimeout；sqlite SQLITE_DEFAULT_TIMEOUT_MS=30_000 缺省被覆盖；duckdb/dm 同理。
- 空串归一正则顺带扩 `clob|numeric`（transfer.ts:362），注释说明各引擎类型串差异。
- 每格 `columns.indexOf(column)`（transfer.ts:359）改为循环外预计算一次 `indexes`（`:340` 已有），内层直接用索引数组取值——现状每单元格 O(列数)。
- 验收：给 sqlite 目标连接注入 35s 的人为慢批（测试用 fake driver），断言不再报 30s 超时；Oracle 目标连接挂起场景 callTimeout 生效（T2 联合验证）。
- 测试：新增 `apps/gateway/test/transfer-timeout.test.ts`（fake driver 记录每次 runParams/query 收到的 `timeoutMs`，断言批写=120000、DDL/DELETE=300000，不再出现 undefined）。

### T2 Oracle 省略超时的缺省收紧（高）
锚点：`drivers/oracle.ts:294`、`:343`（仅显式传值才设 callTimeout，否则 0=无限）、`:148`/`:162`（内省路径）。
- `runParams`/`run` 路径：`opts.timeoutMs` 省略时回落到新增 `DEFAULT_QUERY_TIMEOUT_MS = 30_000`（与其余驱动同名同值），事务内语句同样生效（跑完即 `callTimeout = 0` 清零逻辑保留，oracle.ts:357）。
- 传输路径经 T1 已带显式值，此改动兜的是**其它漏传调用方**；在注释中写明「0 只允许出现在显式声明不限时的路径」。
- 验收：不带 timeoutMs 的 oracle runParams 在 30s 报 `ORACLE_TIMEOUT`（错误码沿用文件内既有语义）而非永久挂起。

### T3 withQueryTimeout 的「取消工作」文档化与补漏（中）
锚点：`drivers/timeout.ts:12-33`。
- 不改竞态结构（改动收益低风险高），但：调用无 `onTimeout` 时超时后 work 仍在跑是**已知语义**，在 JSDoc 写明「调用方必须提供 onTimeout 或保证 work 自带终结」；grep 全部调用点，为 dm.ts:113/183/355 补 onTimeout（销毁连接），无能力时至少在注释标记残留风险。
- 验收：dm 超时路径不再留下在途语句（测试可用假连接断言 destroy 被调）。

## WP2 流式覆盖与数据完整性（独占 `apps/gateway/src/drivers/postgres.ts` + `features/transfer.ts` 读取路径 + `packages/core/src/capabilities/transfer.json`）

### T4 PostgreSQL 实现 iterateRows（高）
锚点：`drivers/postgres.ts:373-440`（runOnClient/streamCollect）、`drivers/mysql.ts:493-561`（参照实现）、`drivers/types.ts:49-53`（RowStreamDriver）。
- 用 pg 既有的 `new PgQuery + query.on('row')` 事件模型包 async generator（**不加 pg-query-stream 依赖**）：事件驱动 + 内部批数组（2000 行 / 4MB，复用 mysql 的 ROW_BATCH 常量语义），消费方 `await next()` 间隙用 pause 语义——pg 无真正流控，行事件先落到批缓冲，**逐行空闲看门狗**（30s 无行 → `client.release(true)` + reject）替代总时长看门狗，与 mysql.ts:507-516 同语义。
- 提前退出/取消：`return()` 路径 release(true) 销毁连接终止服务端查询；事务内不销毁（沿用现有约束）。
- `supportsRowStream` 自动生效（能力探测按 types.ts:53 鸭子类型），transfer.ts:250 无需分支改动。
- SQL Server / Oracle / DM 流式：本期**不做**（node-mssql/oracle-db 的 fetch 流语义差异大，各立后续专项），但在 transfer.ts 非流式分支注释列出受影响引擎清单，配合 T5 保证不丢数据。
- 验收：pg 源 200 万行迁移 RSS 峰值 < 512MB（手工基准，记录进 PR 描述）；服务端停止吐行 30s 报 `PG_TIMEOUT`（措辞含「无数据」）。
- 测试：`apps/gateway/test/transfer-stream-pg.test.ts`（外部引擎门控：仅 `AIDB_TEST_PG_PORT` 存在时运行，模式同现有 external 门控测试）。

### T5 非流式路径禁止静默截断（高）
锚点：`features/transfer.ts:252-266`（不检查 set.truncated）、`:282`、`:394`（limitReached 只看行数）、`drivers/types.ts:60`（MAX_RESULT_BYTES=64MB）、`routes.ts:340-357`（审计 meta）。
- 读取生成器 yield 前检查 `sourceBatch.truncated`：
  - `rows >= maxRows` → `limitReached: true`（现状已有）；
  - 否则（即字节预算先触发）→ 契约 #2 的 `truncatedBy: 'bytes'`，且**表结果置 error**（非静默、非部分成功）：错误文案「源表超过单次整读上限（64MB/10 万行），请缩小 limit 或改用支持流式的源引擎（MySQL/PostgreSQL）」。理由：append 少拷是数据错误，replace 先清空后少拷是数据丢失，都必须显性失败。
- `TransferTableResult`/事件字段按契约 #2 扩展；审计 meta 增 `truncated` 表数（routes.ts 属 WP3 文件，**由 WP3 落这段**，WP2 只在 TransferResult 上备好数据——跨包接口以字段为准）。
- 验收：fake driver 返回 `truncated: true` 时表状态=error、错误码 `TRANSFER_SOURCE_TRUNCATED`（新码），UI 走既有 table-error 渲染，零前端改动即可见。
- 测试：并入 `transfer-timeout.test.ts`（同文件不同 describe，避免碎片化）。

### T6 limit 上限显性化（中）
锚点：`features/transfer.ts:146`、`packages/core/src/capabilities/transfer.json`（limit 字段仅 min:1）。
- 用户显式传入 `limit > 100000`：不再静默夹逼，`capabilityBody` 后校验并 400 `LIMIT_OUT_OF_RANGE`（hint 给出上限值）；未传 = 全量（受行数闸=100000 与 T5 截断闸双重显性化）。
- 契约 JSON `limit` 增加 `"max": 100000`，同步 docs/16 transfer 小节字段表；`npm run verify:docs` 守门。
- UI：TransferTool 无 limit 输入口，仅 Agent/工具箱路径受影响；hint 文案进 i18n。

## WP3 SSE 路由与背压（独占 `apps/gateway/src/features/routes.ts` + `apps/gateway/src/routes/shared.ts` 只读引用）

### T7 transfer 流接入 sseWrite（中）
锚点：`features/routes.ts:305`（心跳裸 write）、`:309`（send 裸 write）、对照 `routes/shared.ts:80-85`（sseWrite 护栏，agent/commands/skills/pipelines 中前三者已用）。顺带核对 `pipelines.ts:260` 同为裸 write，**同型问题一并换**（一行改动，同包内）。
- 心跳与 send 全部 `sseWrite(res, ...)`；`closed` 标志继续由 `close` 事件驱动 `shouldAbort`，destroy 后事件自然停发（send 已有 writableEnded 守护）。
- 验收：慢客户端测试——挂起读取的假客户端 + 快进度源，断言 res 在缓冲 >1MB 后被 destroy，传输经 shouldAbort 收敛为取消，网关 RSS 平稳。
- 测试：`apps/gateway/test/transfer-sse-backpressure.test.ts`（supertest 式手工 socket 或 http 直连，模式参照现有 SSE 测试）。

### T8 审计补每表截断标记（低，依赖 WP2 字段）
锚点：`features/routes.ts:340-357`。meta 增 `truncatedTables: number`（读 WP2 的 TransferResult 数据）。纯 additive，无兼容问题。

## WP4 前端与共享传输层（独占 `packages/client/src/index.ts` + `apps/desktop/src/lib/api.ts` + `apps/desktop/src/components/tools/TransferTool.tsx` + `DataCompareTool.tsx`）

### T9 接通 300s 常量并给非流式传输以取消（高）
锚点：`api.ts:1018`（transfer 未传第三参 → DEFAULT_REQUEST_TIMEOUT_MS=30_000；常量 300s 在 :214 定义、仅 :755 的文档导入在用）、`DataCompareTool.tsx:37-50`（sync 无 signal、无重复提交守护）。
- `api.transfer(body, signal?)`：第三参传 `TRANSFER_REQUEST_TIMEOUT_MS`，透传 signal。
- **推荐路线（一次到位）**：`DataCompareTool.sync` 改走 `streamTransfer`（复用 TransferTool 的 reducer 太重，可用极简版：仅收集 table-error 与 done），配 AbortController + 运行中禁用按钮 +「取消」入口。若评审降级为最小修：只接 300s + `setLoading` 期间禁用两个提交按钮 + 超时错误文案提示「后台可能仍在写入，请勿重复提交」。
- 说明：网关侧 `requestExecution` 已把 res close 映射为 cancelExecution，前端 abort → fetch 断连 → 后台停批，链路现成。
- 验收：31s 的传输不再被前端掐断；abort 后网关审计 `aborted: true`。

### T10 接线 eventIdleMs（中）
锚点：`api.ts:395-398`（readSse 未传 eventIdleMs；双层看门狗见 `packages/client/src/index.ts:200-236`）。
- `readSse` 增 `eventIdleMs: 45_000`（3×15s 心跳）；错误文案沿用 idleMessage，秒数从常量插值改为按 eventIdleMs 显示（现有 tr 已参数化）。
- 影响面核对：readSse 亦被 pipeline 等复用——它们同样有 15s 心跳（agent.ts:401、commands.ts:93 均 15s），45s 安全；逐个 grep 调用方确认心跳周期后接线。
- 验收：杀掉网关进程（不发 TCP FIN 的模拟，或事件循环占满的 fake server），45±5s 内前端报 `SSE_CHANNEL_IDLE` 而非 10 分钟。

### T11 帧解析失败不再静默（中）
锚点：`packages/client/src/index.ts:242-246`（catch {} 吞帧）。
- 解析失败计数；结束时若 `!sawTerminal && parseErrors > 0` 抛可诊断错误（新码 `SSE_FRAME_UNPARSEABLE`）。实现约束：readSseStream 是共享纯函数，**用 opts 注入 `expectTerminal?: boolean`**，transfer/pipeline 置 true，agent 回合保持宽容（其终结由 turn 事件保证）。
- 验收：注入坏帧 + 无 done → TransferTool 显示「连接已中断，结果可能不完整」路径由 throw 触发而非静默 done 缺失；健康流零影响。

### T12 误选与取消反馈（低）
锚点：`TransferTool.tsx:352`（`slice(0, 3)` 自动勾选）、`:553`（取消按钮）。
- 去掉自动勾选（空集起步，表头提供「全选」）；或保留但配醒目提示条——评审二选一，倾向前者（replace 模式下误勾选有破坏性）。
- 取消后按钮进入「正在取消…」态直至 fetch settle，覆盖 T13 的等待窗口，杜绝连点。
- 新中文串 → `npm run i18n:extract`；若改按钮态样式，跑 `npm run verify:controls`。

## WP5 取消、失败扩散与并发（独占 `apps/gateway/src/manager.ts` + `features/transfer.ts` 循环结构）

### T13 事务内取消的两级响应（中）
锚点：`manager.ts:1376-1390`（inTx 只标记）、`features/transfer.ts` 批间 `checkAbort()`（已有，批内无）。
- 保持「事务内不销毁连接」的正确约束不动；改进点在**反馈速度**：T1 落地后批超时从 ∞/30s 变为显式值，批内挂起最坏等一个批超时才回滚——为 sqlserver 目标在 runParams 传 timeoutMs 已覆盖。
- `cancelExecution` 在 inTx 分支返回 true 后，transfer 侧在**当前批 settle 的下一个 checkAbort** 立即回滚（现状已如此）；补一条 `emit({type:'cancelling'})` 轻量事件供 T12 的 UI 过渡态（契约 #2 追加 additive 事件类型，docs/05 同步）。
- 验收：replace 传输取消后，UI 在「当前批完成时刻」内转为已取消，且期间按钮为「正在取消…」。

### T14 取消的破坏半径收窄（中）
锚点：`manager.ts:1384-1388`（destroy 全池 + close 整连接）、`manager.ts:1397-1421`（destroyDriverConnections 反射式 destroy）。
- 本期只做**可证明安全的最小改动**：transfer/导出等「本执行独占语句队列」的非事务路径，取消时优先只 destroy 该 execution 正在使用的连接（`activeExecutions` 已记录 connectionId；驱动侧需要「连接句柄 ↔ 执行」映射，mysql/pg 驱动在 acquire 时登记 WeakMap，destroy 仅点名它），找不到映射才回落整池 destroy（现行为，fail-safe）。
- 驱动改动落在 mysql.ts/pg.ts 的 acquire 与 activeExecutions 桥接（manager 传入 executionId 已有：`RunOptions.executionId`，mysql.ts:493-499 已消费 signal，补登记即可）。
- 验收：同连接并发两个查询，取消其一，另一个不受扰（新测试用两个假/真执行断言未被 destroy 的连接仍可查询）。
- 风险控制：WeakMap 登记失败（结构探测失败）→ 静默走旧路径，行为不回退。

### T15 连接级失败的短路熔断（中）
锚点：`features/transfer.ts:446-479`（per-table catch 后继续）、`:233`（每建一表全量 schema 重刷）。
- 失败分类：错误码 ∈ {连接/池/网络族：`POOL_TIMEOUT`、`ECONNRESET`、`PROTOCOL_CONNECTION_LOST`、`MYSQL_TIMEOUT`、`PG_TIMEOUT`、`SQLITE_TIMEOUT`、`MSSQL_ERROR`(含 timeout 文案)…} 视为「连接疑似不可用」；**连续 3 张表**命中 → 剩余表批量置 `skipped`（`TransferTableResult.status` 已有 skipped 枚举，UI 已渲染 canceledCount/skippedCount），错误信息统一「源/目标连接疑似不可用，已跳过剩余 N 张表」。
- 分类清单写成模块常量 + 注释，宁可多跑一张表也不误熔断（3 连击阈值）。
- schema 重刷优化：`createMissing` 建表后仅对新表做定向确认（describe 单表可得时），不可得保持全量重刷；标注为性能顺带项，失败路径行为不变。
- 验收：fake driver 前 3 表抛 ECONNRESET、第 4 表成功，断言第 4~50 表全部 skipped 且总耗时 < 单表超时×3。

### T16 池挤兑的可见性（低）
锚点：`drivers/mysql.ts:213`（connectionLimit 5）、`postgres.ts` pool max 3、`sqlserver.ts:49`（max 3）、`mysql.ts:238-249`（POOL_TIMEOUT hint 为空）。
- 不改池参数（改大伤远端 max_connections，见 mysql.ts:214-216 注释的既有取舍）；给 `POOL_TIMEOUT` 补 hint：「同连接并发任务过多，等待 10s 未获得连接；数据传输进行中时请错峰执行其它查询」。
- 可选后续：为传输开专用池（连接级配置项），本期不做，记录于「设计留白」。

---

## 分期与顺序

| 期 | 内容 | 判据 |
|---|---|---|
| 第 1 期（止血，可独立发版） | T1、T5、T9、T2 | 30s 腰斩与静默少拷两类投诉归零；数据对比「替换同步」不再假失败 |
| 第 2 期（覆盖面与灵敏度） | T4、T7、T10、T11、T6 | pg 源大表可迁；慢客户端不再放大内存；断链感知 ≤45s |
| 第 3 期（语义打磨） | T3、T8、T12、T13、T14、T15、T16 | 取消反馈可解释；故障不跨表扩散 |

依赖关系：T5→T8（字段先行）；T13 的 cancelling 事件被 T12 消费（第 3 期内 T13 先行）；其余各期内部可并行。WP 间文件独占，跨包只经「契约」小节的导出符号。

## 回归与验收清单（全部完成后统一执行）

1. `npm run verify`（docs → terms → controls → i18n → typecheck → test → build；e2e 本地可选）。
2. 新增测试文件确认已进 `apps/desktop/package.json` test allowlist（WP4 部分）与 gateway glob（自动）。
3. 手工矩阵（外部引擎门控，参照 `.github/workflows/external-engines.yml` 的变量）：
   - MySQL→PG / PG→MySQL / MySQL→Oracle / SQLite→SQLServer 各一组 ≥50 万行含 TEXT/BLOB；
   - replace 模式中途取消 × 各引擎；
   - 64MB 截断路径（构造宽表）：断言显性 error 而非成功；
   - 传输期间同连接跑编辑器查询：POOL_TIMEOUT hint 出现、取消互不伤（T14 环境允许时）。
4. `docs/CHANGELOG.md` 发版时补用户可感知条目（修复超时/不再静默截断/取消更跟手）。

## 设计留白（本期明确不做）

- SQL Server / Oracle / DM 的行级流式读取（驱动 fetch 流语义各异，另立专项）；
- 传输专用连接池与连接隔离；
- 断点续传 / 表内分片并行（当前原子性边界「单表一事务」保持，见 transfer.ts:93-96 注释）；
- `withQueryTimeout` 改为 AbortController 化重写（收益低风险高，先以文档化+补 onTimeout 收敛）。
