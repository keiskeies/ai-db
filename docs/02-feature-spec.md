# AiDB Studio — 功能设计规格

> 版本：v0.4-dev（对应应用 0.0.13） · 关联：[架构](./01-tech-architecture.md) · [UI/UX](./03-ui-ux-design.md) · [Agent](./04-ai-agent-design.md) · [发布记录](./CHANGELOG.md)

## 1. 功能全景（Navicat 对标矩阵）

| 能力域 | Navicat 对应 | AiDB v0.3 | 说明 / 差异 |
|---|---|---|---|
| 连接管理 | Connection | ✅ | 11 种关系型（含达梦 DM8、DuckDB、TimescaleDB）+ TDengine/InfluxDB + MongoDB + Redis + Cassandra/ScyllaDB + Neo4j/Memgraph/FalkorDB/ArangoDB + Qdrant/Milvus/Weaviate + Elasticsearch/OpenSearch + 15 种国产协议别名；引擎按模型/协议族分组（文件、MySQL 系、PG 系、Oracle/达梦、SQL Server、OLAP、时序、文档、键值、图、向量、搜索、宽列）、颜色、只读、SSH 隧道、测试连接 |
| 对象浏览器 | 导航窗格 | ✅ | 库→表/视图→列/索引/外键；搜索、右键、刷新、懒加载 |
| 数据网格 | 表数据查看器 | ✅ | 分页/单列与多列排序/过滤/编辑/表单逐行编辑/增删行/复制/导出/打印预览/列显示管理/窗口化虚拟渲染（超过 200 行按可视区+overscan 渲染） |
| SQL 编辑器 | 查询编辑器 | ✅ | 多标签、高亮、基于当前 schema 的表/列自动补全、执行选区、行数上限（100/500/1000/5000）、多结果集、历史、EXPLAIN、格式化 |
| 表设计器 | 设计表 | ✅ | 可视化列/索引编辑，DDL 预览后执行；外键查看 |
| 导入导出 | 导入/导出向导 | ✅（导入 CSV/JSON/XML/XLSX/XLS；导出 CSV/JSON/SQL/XML/XLSX） | 映射预览；移动端仅导出分享 |
| 备份/还原 | 备份 | ✅ | 逻辑 dump、列表、恢复、定时备份；MySQL/PG 基础 dump |
| 结构对比/同步 | Schema Diff | ✅ | 新增/删除表、列变更、索引差异，目标方言 DDL，一键同步 |
| 用户与权限 | 用户管理 | ✅（按引擎） | MySQL/PG/SQL Server/Oracle/ClickHouse 列表、创建、删除、授权；需管理员权限 |
| 服务器监控 | Monitor | ✅（按引擎） | 指标卡 + 会话列表 + 终止会话 |
| 定时任务 | Scheduler | ✅ | 定时 SQL / 备份，启停、立即执行、状态 |
| ER 图 | 模型 | ✅ 只读 + SVG | 外键关系卡片 + 连线 + SVG 导出；可视化建模仍为后续 |
| 查询构建器 | Query Builder | ✅ | 两表连接、列选择、WHERE、排序、LIMIT → SQL |
| 数据库搜索 | Find in Database | ✅ | 表/列/注释 + 文本列数据命中 |
| 数据传输 | Data Transfer | ✅ | 跨连接复制结构+数据，追加/替换，自动建表 |
| 数据对比 | Data Sync | ✅（基础） | 行数 + 主键指纹对比；差异表替换同步 |
| 数据生成 | Data Generation | ✅ | 按列语义/类型 + 外键生成测试数据 |
| 数据字典 | Data Dictionary | ✅ | Markdown / DDL / JSON 导出 |
| 高级对象 | Objects | ✅ 查看 | 触发器 / 函数 / 序列 / 事件定义 |
| SQL 片段 | Snippets | ✅ | 保存/插入/删除常用 SQL |
| SQL 文件 | Run SQL File | ✅ | 打开、保存、脚本执行 |
| 结果图表 | Charts | ✅ | 查询结果柱状/折线/饼图 |
| **AI Agent** | — | ✅ **核心差异** | 56 工具、4 权限模式、四层记忆、Claude Code 式对话 |
| **多端** | 仅桌面 | ✅ **核心差异** | 桌面 3 端 + 移动 2 端，会话/记忆同步 |

## 2. 连接管理

### 2.1 字段
| 字段 | 类型 | 说明 |
|---|---|---|
| name | string | 显示名，唯一建议 |
| engine | sqlite \| mysql \| mariadb \| postgresql \| cockroachdb \| sqlserver \| oracle \| clickhouse | 驱动类型 |
| color | 枚举 7 色 | 标签色，用于树与标题条 |
| host/port | string/number | 默认 127.0.0.1:3306/5432 |
| database | string | 默认库（SQLite 为文件路径） |
| username/password | string | 加密存储 |
| ssl | boolean + 证书路径 | MySQL/PG SSL |
| ssh | {enabled, host, port, user, authMethod(password/key), password, privateKeyPath, passphrase} | 隧道 |
| readonly | boolean | 强制只读（覆盖 Agent 权限） |
| environment | dev \| staging \| prod | 生产环境 UI 红色警示，破坏性操作强制审批 |
| group | string | 分组（默认/自定义） |

### 2.1 引擎支持

| 引擎 | 默认端口 | 连接字段 | 备注 |
|---|---|---|---|
| SQLite | — | 文件路径 | readOnly 以文件模式打开 |
| MySQL | 3306 | host/port/db/user/pass | SSH / SSL |
| MariaDB | 3306 | 同上 | MySQL 协议 |
| PostgreSQL | 5432 | 同上 | Schema 分组 |
| CockroachDB | 26257 | 同上 | PG 协议 |
| SQL Server | 1433 | 同上 | dbo schema、IDENTITY |
| Oracle | 1521 | 服务名 / SID | thin 模式，无 Instant Client |
| ClickHouse | 8123 | HTTP/HTTPS | 数据库即 schema |

### 2.2 行为
- 新建/编辑/复制/删除；删除需确认；凭据不明文回显（显示 `••••`）。
- 测试连接：10s 超时，返回版本、延迟、当前用户。
- 双击连接 → 展开对象树；首次连接写入 schema 缓存。
- 只读开关生效于 UI 与 Agent（服务端强制）。
- 生产环境：连接标签/状态栏红色；Agent `full` 模式下仍强制破坏性审批。

## 3. 对象浏览器

- 层级：Connection → Database/Schema → Tables / Views → Columns / Indexes / Foreign Keys / Triggers（只读）。
- 节点图标区分表/视图/系统表；表旁显示近似行数（缓存，可刷新）。
- 顶部搜索框：模糊过滤当前树；回车定位第一个结果。
- 右键菜单：
  - 表：打开数据、设计表、新建查询（生成 SELECT）、复制名称、导出数据、生成 DDL、AI 解释此表、AI 优化查询。
  - 库：新建查询、刷新、备份、AI 巡检。
  - 连接：连接/断开、刷新、编辑、复制、删除、只读切换。
- 拖拽表名到编辑器/Agent 输入框 → 插入引用（`@table`）。
- 状态：连接中/已连接/错误（悬浮显示错误详情）。
- 结构变更自动失效：任一客户端（桌面 / Web / 移动端）改动结构后，其它在线客户端经 `/ws` 收到 `schema_changed` 并自动重载，无需手动刷新。正打开的表设计器若有未保存修改，弹出「重新加载 / 保留我的修改」而不静默覆盖。

## 4. 数据网格

### 4.1 查看
- 默认 `SELECT * FROM t LIMIT 100 OFFSET 0`；可切换每页 50/100/200/500。
- 列头：类型徽标（int/text/json/timestamp）、排序（ASC/DESC/无）、宽度拖拽、冻结前 2 列。
- 单元格：NULL 灰斜体、二进制显示 `<BLOB n bytes>`、JSON 格式化预览、长文本悬浮全文。
- 底部状态：行数、耗时、页码。
- 过滤条：可视化条件（列/操作符/值，AND/OR）+ 直接输入 WHERE 片段；与排序一起持久化到标签页。

### 4.2 编辑
- 双击进入编辑；主键定位；提交时生成参数化 UPDATE；失败回滚单元格并提示。
- 支持新增行（空白行 + 必填校验）、删除行（二次确认，展示 WHERE）。
- 批量粘贴（从 Excel 复制的 TSV）→ 映射预览 → 批量 INSERT（事务）。
- 无主键表：只读并提示（避免误更新），可显式"强制编辑"（按 rowid/全部列匹配，需确认）。
- 类型转换在服务端完成，错误以单元格级错误提示。

### 4.3 导出
- 当前结果或整表 → CSV（UTF-8 BOM）/ JSON / SQL INSERT / XML / XLSX；非 SQL 引擎导出当前语句结果（CSV/JSON/XML/XLSX，不生成 INSERT），需要语句而非表名。
- 选择列、是否含表头、NULL 表示、行数上限。
- 移动端：调用系统分享。

## 5. SQL 编辑器

- CodeMirror 6；SQL 方言高亮；关键字/表名/列名补全（来自 schema 缓存）；括号匹配；多光标。
- 多标签：草稿自动保存（本地存储 + 元数据库），关闭提示未执行修改。
- 执行：`Cmd/Ctrl+Enter` 执行全部或选区；`Cmd/Ctrl+Shift+Enter` 执行当前语句；危险语句红色执行按钮。
- 结果：多结果集 Tab；消息面板（影响行数、耗时、警告）；错误定位行号。
- 查询历史：按连接过滤，可搜索、收藏（收藏置顶）、插入编辑器；默认保留最近 1000 条、90 天，条数与天数可在设置里调整，收藏项不参与裁剪。
- EXPLAIN：MySQL `EXPLAIN FORMAT=JSON`、PG `EXPLAIN (FORMAT JSON)`、SQLite `EXPLAIN QUERY PLAN`，结构化展示 + AI 解读按钮。
- 格式化：基础 SQL formatter（关键字换行/缩进）。
- 只读连接禁写；生产连接执行写操作弹确认。

## 6. 表设计器

- 打开表：加载列（名称/类型/长度/精度/非空/默认/自增/主键/注释）、索引、外键。
- 编辑：增删列/索引；类型下拉按方言；修改列名/类型时展示"将重建表"风险提示（SQLite）。
- DDL 预览：实时生成 ALTER/CREATE 语句，可复制；执行前确认。
- 新建表：可视化表单 + DDL 预览；创建后自动刷新树。
- 危险变更（删列、改类型）在 `ask/auto` 下需审批。

### 6.1 关系图（只读 ER）

- 入口：连接右键 / 表右键 / 侧栏关系按钮；显示当前库（或 Schema）的所有表。
- 布局：三列自动排布结构卡片（列名 + 类型 + 主键高亮 + 行数估计），画布可滚动；外键绘制贝塞尔连线，悬浮显示 `表(列) → 目标表(列)`。
- 交互：点击卡片打开数据；刷新结构；新建查询；浅/深主题适配；空库显示引导。
- 性能：布局在客户端完成，适合数十张表；>200 张表时仅展示当前 Schema 并提示。

## 7. 导入导出

- 数据导入：CSV / JSON / XML / XLSX / XLS（JSON 取对象数组；XML 取 `<row>`/`<record>`/`<item>` 记录或 Excel 2003 SpreadsheetML 的 `<Row>/<Cell>/<Data>`；XLSX 按 workbook.xml 关系定位首个工作表并解析共享字符串；XLS 解析 CFB/BIFF8 首个工作表；均在浏览器侧转成表格）→ 分隔符/首行表头 → 列映射（目标表/列/类型）→ 预览前 20 行 → 事务批量插入 → 报告（成功/失败行）。
- 文档/向量/搜索集合导入：同一份 CSV 按列名生成文档，`id` 列映射主键（MongoDB 与搜索库写入 `_id`）、`vector` 列解析 `[0.1, 0.2]` 或空格分隔的数组，单批 200 条、上限 5000 行，只读连接拒绝。
- 导出：结果集或整表；格式 CSV/JSON/SQL/XML/XLSX；文件路径；大表分批；MongoDB/Redis/图/向量/搜索等引擎按当前语句导出。
- 安全：导入仅允许 INSERT；类型错误行记录并跳过（可配置整批失败）。

## 8. 备份与还原

- SQLite：文件级快照（`VACUUM INTO`）+ 逻辑 SQL dump。
- MySQL：`SHOW CREATE TABLE` + 分批 SELECT 生成 INSERT dump（v0.1 基础；大库提示用原生工具）。
- PG：结构 + `COPY` 文本导出基础版。
- 备份落盘到用户目录 `AiDB/backups/<connection>/<timestamp>.sql`；列表可还原（危险操作，强制确认）。
- Agent 可在破坏性操作前调用 `backup_database` 自动快照（`auto/full` 模式默认开启"变更前快照"）。

## 8.5 AI 具体能力（v0.2）

| 能力 | 输入 | 产出 | 落地位置 |
|---|---|---|---|
| 数据库体检 | “给数据库做一次体检” / `/audit` | 缺主键、外键缺索引、重复索引、空表；按 high/medium/low 排序；每条附修复 SQL | Agent 工具卡 + 可展开 findings |
| 数据质量 | “检查 orders 的空值/重复” / `/quality` | 行数、每列空值率/空串/不同值、重复主键组；建议排查 SQL | 统计表 + findings |
| 图表分析 | “按 status 统计 orders 并画柱状图” / `/chart` | 柱状/折线/饼图（圆角花瓣玫瑰图），直接渲染在对话中，可打开 SQL | Chart Card（SVG + hover tooltip + 自适应坐标标签） |
| SQL Copilot | 编辑器选中 SQL → AI 解释 / AI 优化 | 执行计划解读、改写 SQL、精确索引 DDL、验证查询 | 一键送入 Agent |
| 修复闭环 | 体检/质量 finding | “打开到编辑器”/复制；审批后执行；写前备份 + 审计 | Agent 工具卡 / 编辑器 |

## 8.6 生产力工具（v0.3）

> 每个工具箱模块都有一份能力契约（`packages/core/src/capabilities/<id>.json`），声明字段、类型、约束、状态与对应 Agent 工具。契约同时服务 Agent 能力目录、REST 参数校验与 UI 表单渲染，详见 [功能能力契约](./16-capability-contract.md)。Agent 能用工具直接调的功能标记在「Agent」列。

| 工具 | 入口 | 行为 | 安全 |
|---|---|---|---|
| 数据库搜索 | 工具箱 → 数据库搜索 | 对象名/注释 + 最多 25 张表的文本列 LIKE 搜索，返回命中行预览 | 只读 |
| 查询构建器 | 工具箱 → 查询构建器 | 选表/连接/列/WHERE/排序/行数 → SQL → 编辑器 | 只生成，不执行 |
| 结构对比同步 | 工具箱 → 结构对比同步 | 两连接 DDL diff，新增/删除/变更，生成目标方言 SQL，执行同步 | 目标只读拒绝；破坏性确认；审计 |
| 数据对比 | 工具箱 → 数据对比 | 行数 + 主键 DISTINCT/MIN/MAX 指纹；差异表替换同步 | 覆盖写入需确认 |
| 数据传输 | 工具箱 → 数据传输 | 选择源表，目标缺表自动建，追加/清空后写入，批 200 行；SSE 实时展示逐表阶段、写入行数、耗时与失败详情 | 目标只读拒绝；审计；断开即停止后续批次 |
| 数据生成 | 工具箱 → 数据生成 / Agent | 按列语义、类型与外键生成 1–5000 行；预览/插入 | 写入需确认/审批 |
| 服务器监控 | 工具箱 → 服务器监控 | 引擎指标、会话；10s 自动刷新；终止会话 | 终止需确认；审计 |
| 自动化任务 | 工具箱 → 自动化任务 | SQL/备份任务，最小 30s 间隔，立即运行、启停、状态 | 调度器每 15s 检查；审计 |
| 用户与权限 | 工具箱 → 用户与权限 | 账户列表、创建、删除、授权 | 需管理员；审计 |
| 数据字典 | 工具箱 → 数据字典 | Markdown/DDL/JSON，下载 | 只读 |
| 高级对象 | 工具箱 → 高级对象 | 触发器/函数/序列/事件与定义 | 只读 |
| SQL 片段 | 查询 → 片段 | 保存/插入/删除 | 本地元数据 |
| SQL 文件 | 查询工具栏 | 打开/保存/多语句执行 | 多语句需显式按钮 |
| 结果图表 | 查询结果 → 图表 | 柱状/折线/饼图、X/Y 选择 | 只读 |
| ER 导出 | 关系图 → 导出 SVG | 表/列/外键的 SVG 文件 | 只读 |
| 备份恢复 | 设置 → 数据 | 执行备份 SQL 文件 | 强确认 + 审计 |

## 8.7 Navicat 布局与表 / 数据操作（v0.3 对齐）

### 8.7.1 主界面布局
- **顶部功能区**：连接、新建查询、表、视图、函数、用户、其它、查询、备份、自动运行、模型、仪表板 12 个入口。
- **对象树**：连接按分组折叠显示（标题带连接数，折叠状态本地记忆；右键分组可重命名或删除，删除后连接回到「默认」；连接可拖到分组标题完成移动；分组标题可拖动排序并记忆；组内连接可拖到另一连接处排序并记忆），连接 → 数据库 / Schema → 表（数量）/ 视图（数量）分组；固定显示函数 / 存储过程、查询、备份入口。
- **数据库右键菜单**：关闭、编辑 / 新建 / 删除数据库、新建表、新建查询、命令列、运行 SQL 文件、转储 SQL、逆向到模型、在数据库中查找、刷新、复制名称。
- **表 / 视图右键菜单**：打开数据、新建查询、设计、新建表、重命名、复制（结构 / 结构+数据）、查看 DDL、打印表、创建快捷方式（Windows 桌面端）、维护、对象信息、设置权限、导入 / 导出向导、清空、截断、删除、逆向到模型、刷新、AI 解释 / 数据质量、复制名称。

### 8.7.2 表操作
| 操作 | 行为 | 引擎处理 |
|---|---|---|
| 新建 / 设计 | 可视化列、索引、DDL 预览与执行 | SQL 方言（含国产协议别名） |
| 重命名 | 表名迁移 | MySQL/MariaDB/ClickHouse `RENAME TABLE`；SQL Server `sp_rename`；其余 `ALTER TABLE ... RENAME` |
| 复制 | 仅结构 / 结构+数据；自增列重新生成 | 通用 |
| 查看 DDL | 从元数据还原 CREATE + 索引 + 外键 | MySQL 视图走 `SHOW CREATE VIEW` |
| 清空 / 截断 | 清空保留自增；截断重置 SQLite 自增序列 | 按引擎能力 |
| 删除 | 表 / 视图删除，UI 二次确认 | 通用 |
| 维护 | 分析、优化、检查、修复、回收空间 | 引擎支持矩阵；不支持时明确提示 |
| 对象信息 | 列、索引、外键、行数、注释 | 通用 |
| 设置权限 | 跳转用户与权限工具 | SQL 引擎（SQLite 除外） |

### 8.7.3 数据操作
- **数据网格**：行号、记录区间与页码、筛选 / 排序（最多三列，按顺序依次生效）/ 文本视图 / 表单视图（逐行查看与保存，主键只读）/ 打印预览（整表，最多 10000 行，走系统打印对话框）/ 列显示管理（可隐藏列，至少保留一列，按表记忆）、WHERE 输入、可视化筛选构建器；结果超过 200 行时按滚动位置窗口化渲染，行高固定、上下留白占位；只读连接收起所有写入入口（单元格编辑、粘贴、复制行、导入、查找替换、表单保存）。
- **编辑**：双击单元格即时更新；新增行、删除行；主键安全定位；无主键表只读。
- **批量**：行多选、复制（TSV）、粘贴（TSV / Excel）、复制行、批量删除。
- **查找替换**：按列文本查找，先预览匹配行数，再执行替换；可限定当前筛选。
- **导入导出**：CSV / JSON / XML / XLSX / XLS 导入向导（表头、预览、列映射）；CSV / JSON / SQL / XML / XLSX 导出。
- **记录导航**：`第 1-100 条记录（共 900 条）· 第 1/9 页`，每页 50/100/200/500 行。

### 8.7.4 查询窗口
- 双行工具栏：连接 / 数据库下拉 + 运行；保存、查询创建工具、美化 SQL、代码段、执行计划、AI 解释 / 优化、导出、脚本执行、SQL 文件打开。
- 结果区：多结果集、消息、历史、片段、图表页签（柱状/堆叠/折线/饼/散点/热力/雷达；按数值列多选对比，分组柱/堆叠柱/多折线/单列右轴；工具条可复制 SQL、导出 CSV/PNG、放大）。

### 8.7.5 数据库操作
| 操作 | 支持 |
|---|---|
| 新建数据库 | MySQL/MariaDB/PostgreSQL/CockroachDB/SQL Server/ClickHouse |
| 删除数据库 | 同上，需输入库名确认 |
| 重命名数据库 | PostgreSQL/CockroachDB/SQL Server/ClickHouse；MySQL/MariaDB 明确不支持 |
| 转储 SQL | 逻辑 dump 到备份目录 |
| 数据库内查找 | 打开全局数据库搜索 |
| 命令列 / 运行 SQL 文件 | 打开查询窗口 |

> 事务：MySQL、PostgreSQL、Oracle、SQL Server、SQLite 与达梦 DM8 连接支持 Navicat 式的跨请求事务（`POST /tx/begin` / `/tx/commit` / `/tx/rollback`，事务内的 `/query` 带上 `sessionId` 即走被固定的那条连接）；查询工具栏在绑定这些引擎时显示「开始事务 / 提交 / 回滚」，界面流程由 E2E 覆盖（开始 → 写入 → 回滚 → 独立客户端确认只剩种子行）；空闲超过 15 分钟的事务会由后台定时器自动回滚（下一次事务操作也会补一次回收），避免长期占用池内连接。其它引擎的单元格编辑仍即时提交。

## 8.8 非关系型引擎（v0.4-dev）

| 引擎 | 模型 | 对象浏览 | 查询 | 结果 | SQL 专属功能 |
|---|---|---|---|---|---|
| MongoDB | document | database → collection/view；采样 30 条推断字段（含一层嵌套字段）；右键「对象信息」显示并可管理 `$listIndexes` 读到的索引（新建：字段 / 唯一 / 稀疏 / TTL；删除需手输索引名，`_id_` 拒删） | JSON MQL：find / aggregate / count / distinct；支持 filter / pipeline / projection / sort / limit / skip；文档写入 / CSV 导入 / 按 _id 删除；结果网格双击行可编辑整条文档（EJSON 往返，ObjectId / Date 保真） | 文档行，嵌套值为 JSON 单元格 | 禁用 DDL 设计器、结构同步、数据对比、dump、审计体检、图表 |
| Redis | keyvalue | DB 索引 → keys 伪对象 + RediSearch 索引；SCAN 浏览，不执行 `KEYS *`；双击键行打开类型感知详情，详情内可删除键（UNLINK），在详情里设置 / 移除过期时间（EXPIRE / PERSIST）与重命名键（RENAME，目标名已存在则拒绝），工具栏「新建键」按类型创建 string/hash/list/set/zset（已存在则拒绝，可附 TTL），string 键可在详情里改值（SET KEEPTTL 保留 TTL），hash 键可双击字段行改值（HSET）并逐字段删除（HDEL）；list/set/zset 键可按成员增删（RPUSH/SADD/ZADD 与 LREM/SREM/ZREM），list 还能按索引改写（LSET），删空即整键消失，索引节点可删除索引（FT.DROPINDEX，文档保留） | 单条命令控制台；SCAN / HGETALL / ZRANGE / FT.SEARCH 等类型化结果 | key/value、field/value、member/score、索引文档行；详情含 TTL / 规模 / 编码 | 禁用 DDL、结构同步、备份、SQL 工具；Redis Stack 模块自动识别 |
| Neo4j | graph | database → 节点标签 / 关系类型；采样 30 个节点/关系推断属性 | Cypher 控制台；支持 `$params`；`EXPLAIN` / `PROFILE` 计划以 JSON 返回 | 节点/关系/路径为 JSON 单元格，`resultKind=graph`；支持表格/图视图（力导向布局、缩放平移、拖动节点、属性面板、搜索高亮） | 禁用 SQL 工具、DDL、结构同步、备份；超大图（>140 节点）自动退回环形布局 |
| Qdrant | vector | collection → 维度 / 距离 / payload 字段；对象树菜单可新建 / 删除集合；「对象信息」列出 payload 索引并可按字段建删（keyword / integer / float / text / bool / geo） | JSON：`scroll` 浏览或 `vector` / `text` 检索；批量写入、CSV 导入与按 id 删除；双击结果行整条编辑（读回 vector + payload，按 id 覆盖写回） | id/score/payload 行，`resultKind=vectors` | 禁用 SQL 工具与 SQL DDL 设计器；文本检索需 Embedding |
| Milvus | vector | collection → field schema / 维度 | JSON：`scroll` 查询或 `vector` / `text` 检索；批量写入与按 id 删除 | id/score/entity 行，`resultKind=vectors` | 禁用 SQL/DDL 与建集合（需要完整字段定义）；文本检索需 Embedding |
| Weaviate | vector | class → properties / vectorizer；对象树菜单可新建 / 删除 class，对象信息可追加 property | JSON：scroll 或 nearVector 检索（GraphQL）；双击结果行整条编辑（读回 vector + properties，按 id 覆盖写回） | id/score/properties 行，`resultKind=vectors` | 禁用 SQL/DDL；文本检索需 Embedding |
| Memgraph | graph | 节点标签 / 关系类型（复用 Bolt） | Cypher 控制台 | 节点/关系 JSON 行 | 禁用 SQL/DDL；多库能力有限 |
| FalkorDB | graph | graph → 节点标签 / 关系类型；采样 30 个节点/关系推断属性 | Cypher 控制台，Redis `GRAPH.QUERY`；参数内联为 `CYPHER k=v` | 节点/关系 JSON 行，`resultKind=graph` | 禁用 SQL/DDL；暂无可视化索引管理 |
| Cassandra / ScyllaDB | widecolumn | keyspace → table；列、主键/分区键 | CQL 控制台，支持 `?` 参数；无 JOIN | 行结果 | 禁用 SQL/DDL 设计器；不支持 JOIN |
| TDengine | timeseries | database → 超级表/子表；列、TAG | SQL 控制台，REST 6041；单语句 | 行结果 | 网格编辑关闭（时序数据不支持 UPDATE 语义） |
| InfluxDB | timeseries | database → measurement；列类型来自 information_schema | SQL 控制台（InfluxDB 3 /api/v3/query_sql，DataFusion）只读；EXPLAIN 可用；工具栏「写入行协议」走 /api/v3/write_lp 写入 | 行结果 | DDL 与网格编辑关闭；写入只走行协议 |
| ArangoDB | graph | database → 文档集合 / 边集合（对象树可新建与删除，`_` 系统集合除外）；采样 30 个文档推断属性 | AQL 控制台（HTTP `/_api/cursor`）；支持 `@bindVar` 与 `@@collection`；文档写入/覆盖与按 `_key` 删除走 `/_api/document`；「对象信息」列出 `/_api/index` 的索引并可建 inverted / 删除；结果网格双击行按 `_id` 的「集合/键」句柄读回整条文档编辑，保存按 `_key` 覆盖写回 | 文档 JSON 行；带边/路径的结果渲染图视图 | 禁用 SQL/DDL；REMOVE 无 FILTER 视为破坏性 |
| Elasticsearch / OpenSearch | search | 索引 → mapping 字段；对象树菜单可新建 / 删除索引，对象信息可追加 mapping 字段 | JSON `_search` DSL；批量写入、CSV 导入与按 id 删除文档；双击结果行整条编辑（读回 `_source`，按 `_id` 整条索引写回） | `_id`/`_score`/`_source` 行，`resultKind=documents` | 禁用 SQL 工具与 SQL DDL 设计器；写入需非只读连接 |

协议别名：金仓 / openGauss / GaussDB / 瀚高 / Vastbase / IvorySQL 复用 PostgreSQL 驱动与方言；OceanBase / TiDB / PolarDB / TDSQL / GBase 8a / Doris / StarRocks / GreatSQL / GoldenDB 复用 MySQL 驱动与方言。openGauss/GaussDB 默认 sha256 认证需实例改为 md5 或使用兼容认证；Doris/StarRocks/GBase 8a 的 DDL 能力按 `EngineMeta.capabilities` 关闭设计器。

安全：只读连接在网关侧按语言分类拦截；MongoDB、Redis、Neo4j/Memgraph/FalkorDB、ArangoDB、Cassandra/ScyllaDB、向量检索与搜索 DSL 均有独立分类器；非 SQL 连接上的 SQL 专属 Agent 工具返回 `UNSUPPORTED_ENGINE`，并提示改用 `run_mql` / `run_redis` / `run_cypher` / `run_aql` / `run_cql` / `vector_search` / `search_index`；`manage_index` 与 `alter_table` 是按能力开放的例外：前者在声明 `indexManage` 的引擎上建删索引（MongoDB 集合、Qdrant payload 字段、ArangoDB），后者只在声明 `fieldAdd` 的引擎上追加字段（Elasticsearch/OpenSearch mapping、Weaviate 类属性），其它结构性变更仍拒绝。

## 8.9 仪表板（v0.4）

设计全文见 [14 仪表板设计](./14-dashboard-design.md)。这里是功能面：

| 能力 | 说明 |
|---|---|
| 每库一块板 | 作用域是 `连接 + 数据库`，与 Agent 上下文、`AI_DB.md` 同一套 scope；侧栏数据库右键、侧栏底栏、ribbon 三处入口 |
| 活查询卡片 | 卡片存 SQL 而非数据快照，刷新即重新执行；打开时先画上次结果快照，再后台重算 |
| AI 草稿生成 | 「让 AI 补一批」按 brief 指标口径 + 收藏 SQL + 表结构推断出候选，可选一次模型调用只做挑选/命名/定类型，逐条试跑通过才入板 |
| 单卡需求生成 | 新建卡片里输入一句需求，「AI 生成并预览」按聚焦 schema + brief/术语/示例 SQL 生成单条只读聚合 SQL，先试跑 200 行并出图/表格预览；可继续改 SQL、单独预览后再保存；离线退回 brief/指标模板 |
| 草稿 vs 固定 | 生成永远只替换 `pinned = 0` 的草稿；用户固定的卡片不会被覆盖，可一键丢弃全部草稿 |
| 收藏导入 | 从收藏的 SQL 里勾选，一键钉成卡片（比让模型猜口径更准） |
| 查询页入板 | 结果图表上「加入仪表板」把当前图表的 SQL、类型、X/Y 列原样钉到当前库的板 |
| 板级时间范围 | 全部 / 近 7 / 30 / 90 天 / 近 1 年；只作用于标了时间列的卡片，用外层包裹实现，绝不改写卡片 SQL |
| 只读保证 | 非只读语句、多语句、引用已禁用表或限定禁用列的卡片一律拒绝（`TABLE_DISABLED` / `COLUMN_DISABLED`，裸列靠 schema 裁剪）；只读连接同样可用 |
| 护栏 | 单板 12 张上限、刷新并发 2、行上限 2000、快照落库截 200 行；单卡失败不挡整板 |
| 定时刷新 | 默认关闭，逐板显式开启（5 分钟 / 30 分钟 / 2 小时 / 天），复用 `JobScheduler` 节流与通知渠道；跑完把 `n/m 张已刷新` 写回板状态 |
| 导出为报告 | 把当前卡片结果摊成 `ReportSpec`，建 report artifact 并记一次成功 run，走现成 deck 渲染导出 PPTX——仪表板负责日常观察，报告负责一次性汇报 |
| 不支持的引擎 | 非 SQL 系（Mongo / Redis / Neo4j / ES）不提供仪表板入口 |

## 8.10 数据流处理（v0.4）

一条流水线 = 顺序执行的类型化步骤：**取数 → 加工 → 写出**。定义是纯 JSON（`PipelineSpec`），存在 Gateway 本地库，可被自动化任务按 id 选中定时运行。

| 步骤 | 作用 | 关键字段 |
|---|---|---|
| `http.fetch` | 接口取数 | `url` / `method` / `headers` / `auth+credential` / `extract`（JSONPath） / `paginate`（page·cursor） / `stateField`+`stateParam`（增量断点） |
| `db.query` | 库内取数 | `connectionId` / `database` / `sql`（可绑 `{{ }}`） / `maxRows` |
| `map` | 清洗与投影 | `select` / `explode` / `filter` / `project`（列 = 表达式） / `distinct` / `sortBy` / `limit` |
| `sql` | SQL 计算 | `sql`（表名固定 `input`，跑在内置 DuckDB 内存里，不回写业务库） |
| `script.js` / `script.py` | 脚本加工 | `code`（`transform(rows, ctx)`）、`timeoutMs`、`maxRows` |
| `db.write` | 写库 | `table` / `mode`（追加 / 清空重写 / 按主键先删后插） / `keyColumns` / `columns` 映射 / `createMissing` / `batchRows` |
| `http.push` | 推送接口 | `url` / `bodyMode`（整批数组或模板） / `batchRows` / `concurrency` / `stopOnError` |

| 行为 | 说明 |
|---|---|
| 表达式语言 | 过滤、投影、`{{ }}` 绑定共用一套总量安全子集（无赋值、无循环、拿不到原型链），支持中文列名与 30 余个白名单函数；JSONPath 实现 RFC 9535 的选取/切片/递归/过滤器子集 |
| 步骤间传递 | 每步输出挂进 `{{ steps.<id>.rows / .raw / .count }}`，另有 `{{ params.* }}`、`{{ state.* }}`、`{{ run.batchAt }}` |
| 增量运行 | 取数步骤可记录字段最大值作为断点，只在整条成功后回写；失败保留旧水位，重跑覆盖同一批 |
| 试运行 | 跑到第 N 步，目标步骤只渲染真实 SQL / 请求体不执行；预览不落历史、不动断点。带 `execute: true` 的试运行会真实执行并照常记录运行历史、状态与审计（与正式运行同口径，只是作用范围截止到第 N 步） |
| 运行可观测 | 每步状态、耗时、入/出行数、样本行、渲染出的语句与错误提示进 `pipeline_runs`，保留最近 40 次，SSE 实时推进度 |
| 脚本边界 | 子进程执行，stdin 收 `{rows, params, state, run}`、stdout 回 `{rows, state}`；环境变量按白名单传递，没有数据库句柄与网络客户端；默认关闭，需在面板顶部显式允许 |
| 密钥 | HTTP 认证只引用凭证 id，密文用 AES-256-GCM 存在 Gateway 本地库，spec、运行历史、审计与 AI 生成都不会带出明文 |
| 定时 | 自动化任务新增 `pipeline` 类型，`payload.pipelineIds` 可多选，按顺序依次跑；一条失败不中断后面的，任务状态记 `2/3 条成功` |
| 移动端 | 工具箱 → 数据流处理：看步骤链与断点、立即运行（二次确认）、看运行历史与每步 `入→出` 行数；编辑流水线与接口凭证管理只在桌面端 |
| 起草体验 | 新建时给 5 个模板（接口数据入库 / 库到库增量搬运 / 每日汇总统计 / 查库推送接口 / 接口清洗后转发），选中即填好步骤，模板未改的字段进入「还需确认 N 处」清单，点一项展开对应步骤并高亮那个字段，改完自动消失。涉及 SQL 的模板按内置演示库的 `orders` 写，接自己的库时改的就是清单里那几项；e2e 会把「每日汇总统计」从模板一路跑到自动映射 |
| 列映射 | `db.write` 的「按上一步列名自动映射」用上一次运行的输出列 ∩ 目标表真实列名生成映射；目标表不存在时照源列建表，映射留空由写入端按列名对齐 |
| 表达式试算 | `map` 步骤带试算面板：拿上一步的真实样本行现算过滤 / 投影结果，改表达式即时看到前几行，不必整条跑完 |
| 错误定位 | 运行失败的错误（含 hint）在原位置可点击，一步展开并高亮出错的步骤；折叠着的步骤也会显示红色错误摘要 |
| AI 起草 | 面板顶部一句话描述 → 预填 Agent 输入框（提示词固定要求 `manage_pipeline` 先 `validate`、通过后 `create`、再 `run(dryRun=true)` 回报每步行数与渲染出的写入语句）；Agent 侧对不合法 spec 直接拒绝并回显校验信息 |
| 不支持 | 不做分支/并行 DAG、不做跨引擎自动 schema 演进（目标表缺列直接报错并给出列名建议） |

## 9. AI Agent（摘要，详见 04）

- 对话式执行数据库任务；工具调用可视化；计划清单；审批；verbose 折叠；`@` 引用；斜杠命令。
- 写操作审批带预演：DDL 给结构 diff，UPDATE/DELETE 给同谓词的行数与样例行；谓词拆不出时只给整表上限并写明原因，超大表不采样、预演超时不影响审批本身。只读工具可跨连接并发（默认关，同一连接始终串行，开事务或含写即退回串行）。
- 斜杠命令是 Agent 的目的信号：`/compare` 对比数据、`/diff` 看结构差异、`/recon` 查跨源一致性、`/fix` 体检修复；不弹参数表单，Agent 自行推断对象并给出表格/图表/差异清单。
- `/init` 生成并维护 `AI_DB.md` 数据库交接文档：全量清单 + 核心表/Join 手册 + 指标口径 + 坑；后续回合自动注入摘要，schema 漂移时提示重跑。
- 权限四档；生产环境与破坏性操作额外防护。
- 记忆四层 + 记忆管理页；会话历史与跨端同步。
- 模型设置：Provider（Anthropic/OpenAI Compatible/Local）、Base URL、模型名、温度、最大步数、上下文压缩阈值；连接级"Agent 备注"（业务知识注入）。

## 10. 设置

| 分组 | 项 |
|---|---|
| 外观 | 主题（深/浅/跟随系统）、语言（20 种界面语言；桌面端默认英文，可在设置中切换）、字号；界面固定为紧凑密度 |
| 编辑器 | 字体、Tab 大小、自动补全、保存草稿 |
| 查询 | 默认行数、超时、多语句开关（只读脚本不受限）、自动 LIMIT |
| Agent | Provider 与密钥、模型、温度、最大步数、默认权限模式、变更前自动备份、记忆开关、压缩阈值 |
| 网络搜索 | 12 个搜索后端（5 个免密钥 + 7 个 Key）启停、API Key 凭证库、numResults/concurrency/超时、时间范围、语言、去重、重排、安全搜索、健康遥测、出站代理、SearXNG 私有实例 |
| MCP 与工具 | MCP 总开关、内置 filesystem/git/web 的目录与域名配置、外部 stdio Server 增删与工具发现、**Agent 工具目录（56 个，只读展示，不可逐个启停）** |
| Bridge | 监听地址/端口、设备管理（配对码、吊销）、TLS 提示 |
| 数据 | 清空历史、导出审计、重置元数据库（危险） |
| 关于 | 版本、平台、开源许可 |

## 11. 快捷键

| 动作 | Win/Linux | macOS |
|---|---|---|
| 命令面板 | Ctrl+K | Cmd+K |
| 执行 SQL | Ctrl+Enter | Cmd+Enter |
| 执行当前语句 | Ctrl+Shift+Enter | Cmd+Shift+Enter |
| 接受补全提示 | Tab | Tab |
| 新建查询 | Ctrl+T | Cmd+T |
| 关闭标签 | Ctrl+W | Cmd+W |
| 切换 AI 面板 | Ctrl+Shift+A | Cmd+Shift+A |
| 聚焦 Agent 输入 | Ctrl+L | Cmd+L |
| 格式化 SQL | Ctrl+Shift+F | Cmd+Shift+F |
| 保存查询 | Ctrl+S | Cmd+S |
| 刷新对象树 | F5 | F5 |
| 打开设置 | Ctrl+, | Cmd+, |

## 12. 非功能需求

- **可访问性**：焦点可见、对比度 ≥ 4.5:1、全键盘可达、`aria-label`、减少动效偏好。
- **i18n**：所有用户可见文案走字典（zh-CN 默认，en-US 完整）；日期/数字本地化。
- **错误处理**：统一错误对象（code/message/detail/hint）；数据库错误保留原始码；网络断线自动重连（指数退避）。
- **离线**：桌面无网络可用；Agent 可切 离线演示模型；移动端离线可看缓存会话/记忆。
- **可观测**：Bridge 结构化日志（JSON lines）；`/api/health`；启动自检（驱动版本、元数据库可写）。
- **隐私**：默认不向任何第三方发送数据；调用云模型时 UI 明示将发送的表结构/查询内容；可关闭 schema 上下文。
