# AiDB Studio — 多引擎架构与接入矩阵

> 版本基线：0.0.12 · Node.js ≥ 22.13 · 关联：[产品总览](./00-product-overview.md) · [功能规格](./02-feature-spec.md) · [Agent](./04-ai-agent-design.md) · [支持策略](../SUPPORT.md) · [发布记录](./CHANGELOG.md)

## 1. 目标

v0.3 的 8 个关系型引擎已经覆盖 DB-Engines 前四（Oracle / MySQL / SQL Server / PostgreSQL）。v0.4 增加三类缺口：

- 开发者最常用的非关系型：MongoDB（文档）、Redis（键值）。
- 信创/国产数据库：达梦 DM8、金仓、openGauss、GaussDB、OceanBase、TiDB、PolarDB、TDSQL、GBase 8a、Doris、StarRocks、瀚高、Vastbase、IvorySQL、GreatSQL、GoldenDB。
- 为后续向量库、图数据库预留统一的 Transport / Capability 扩展点。

## 2. 四层模型

```ts
type Engine = 'mongodb' | 'redis' | 'kingbase' | /* ... */;
type DataModel = 'relational' | 'document' | 'keyvalue' | 'vector' | 'graph' | 'widecolumn' | 'search' | 'timeseries';
type Transport = 'sqlite-file' | 'mysql' | 'postgres' | 'tds' | 'oracle' | 'clickhouse-http'
               | 'mongodb' | 'redis' | 'bolt' | 'cassandra' | 'dm' | 'qdrant-http' | 'milvus-http' | 'weaviate-http' | 'duckdb-file' | 'elasticsearch-http' | 'tdengine-http' | 'falkordb' | 'influxdb-http' | 'arangodb-http';
type DialectId = 'sqlite' | 'mysql' | 'postgres' | 'mssql' | 'oracle' | 'clickhouse' | 'dm' | 'tdengine' | 'influxdb';
```

| 层 | 作用 | 扩展方式 |
|---|---|---|
| 数据模型 `DataModel` | 决定对象树、编辑器语言、结果渲染 | 新增模型时加渲染器，不复制驱动 |
| 传输 `Transport` | 决定使用哪个驱动实现 | 同一协议可挂多个产品（协议别名） |
| 方言 `DialectId` | 决定 SQL 生成规则 | 新方言只加 `DialectProfile`，别名自动复用 |
| 能力 `Capabilities` | 决定 UI/Agent 哪些功能可用 | 在 `EngineMeta.capabilities` 声明，不散落 `if` |

核心定义在 [`packages/core/src/engines.ts`](../packages/core/src/engines.ts)、[`packages/core/src/types.ts`](../packages/core/src/types.ts)。SQL 方言函数统一通过 `dialectOf(engine)` 归一化，因此金仓、TiDB 等别名不需要复制 `ddl.ts` / `ident.ts`。

## 3. 接入矩阵（41 种）

| 分组 | 引擎 | Transport | Dialect | 能力 |
|---|---|---|---|---|
| 关系型 | SQLite | sqlite-file | sqlite | 全功能；无用户管理 |
| 关系型 | MySQL / MariaDB | mysql | mysql | 全功能 |
| 关系型 | PostgreSQL / CockroachDB | postgres | postgres | 全功能 |
| 关系型 | TimescaleDB | postgres | postgres | 全功能；对象树标注超表与 chunk 数 |
| 关系型 | SQL Server | tds | mssql | 无自动 EXPLAIN |
| 关系型 | Oracle | oracle | oracle | thin 模式；无 SSL；11g 需设置 `AIDB_ORACLE_CLIENT_DIR` 指向 Instant Client |
| 关系型 | 达梦 DM8 | dm | dm | 浏览 + 查询 + DDL；DES-CFB 登录加密需 legacy OpenSSL |
| 关系型 | DuckDB | duckdb-file | sqlite | 浏览 + SQL + 数据编辑；DDL 设计器关闭 |
| 分析型 | ClickHouse | clickhouse-http | clickhouse | 无结构同步/数据对比 |
| 时序 | TDengine | tdengine-http | tdengine | taosAdapter REST（6041）；超级表/子表浏览 + SQL；无网格编辑 |
| 时序 | InfluxDB | influxdb-http | influxdb | 自动分代：3.x 走 `/api/v3/query_sql`（DataFusion SQL），1.x 走 `/query` + InfluxQL（`SHOW MEASUREMENTS` / `SHOW FIELD KEYS` / `/write`），2.x 明确拒绝并说明需要升级到 3；measurement 浏览 + 查询 + EXPLAIN；DDL 关闭 |
| 文档 | MongoDB | mongodb | —（MQL） | 浏览 + 查询 + 结果；无 DDL/备份 |
| 键值 | Redis | redis | —（命令） | 浏览 + 命令 + 结果；识别 Redis Stack 模块与 RediSearch 索引；键可删除（UNLINK）、索引可删除（FT.DROPINDEX）；无 DDL/备份 |
| 宽列 | Cassandra | cassandra | —（CQL） | keyspace/table 浏览 + CQL；无 JOIN/DDL 设计器 |
| 宽列 | ScyllaDB | cassandra | —（CQL） | 复用 Cassandra 驱动与 CQL |
| 图 | Neo4j | bolt | —（Cypher） | 标签/关系浏览 + Cypher + 计划 + 交互式图视图；3.5 等无多库版本自动退回默认会话 |
| 图 | Memgraph | bolt | —（Cypher） | 复用 Neo4j Bolt 驱动；标签/关系浏览 + Cypher + 交互式图视图 |
| 图 | FalkorDB | falkordb | —（Cypher） | Redis 模块（GRAPH.QUERY）；图/标签浏览 + Cypher + 交互式图视图；参数内联为 `CYPHER k=v` 前缀 |
| 图 | ArangoDB | arangodb-http | —（AQL） | HTTP `/_api/cursor` 执行 AQL；文档集合/边集合浏览 + AQL + 交互式图视图；`@bindVar` / `@@collection` 绑定参数 |
| 向量 | Qdrant | qdrant-http | —（JSON） | 集合/维度/payload 浏览 + scroll/向量检索 |
| 向量 | Milvus | milvus-http | —（JSON） | collection/schema 浏览 + query/向量检索；`/v2/vectordb` REST 需 2.4+，缺失时给出明确提示 |
| 向量 | Weaviate | weaviate-http | —（JSON） | class/properties 浏览 + scroll/nearVector |
| 搜索 | Elasticsearch | elasticsearch-http | —（DSL） | 索引/mapping 浏览 + `_search` DSL |
| 搜索 | OpenSearch | elasticsearch-http | —（DSL） | 兼容 Elasticsearch `_search` DSL |
| 国产 PG 系 | 金仓 KingbaseES | postgres | postgres | 全功能；默认端口 54321 |
| 国产 PG 系 | openGauss / GaussDB / Vastbase | postgres | postgres | 全功能；sha256 / md5sha256 / SM3 认证已内置（Vastbase 复用同一兼容流） |
| 国产 PG 系 | 瀚高 / IvorySQL | postgres | postgres | 全功能 |
| 国产 MySQL 系 | OceanBase / TiDB / PolarDB / TDSQL / GreatSQL / GoldenDB | mysql | mysql | 全功能；行为差异见 notes |
| 国产分析型 | GBase 8a / Doris / StarRocks | mysql | mysql | 查询可用；DDL/结构同步关闭 |

`EngineMeta.notes` 会展示在连接表单里，例如 openGauss 的认证限制、Redis 的 SCAN 采样说明。

### TimescaleDB（关系型补充）

- 复用 PostgreSQL 驱动与方言，因此建表/改表、数据网格编辑、结构同步、备份等关系型能力全部可用。
- 额外读取 `timescaledb_information.hypertables`，在对象树注释里标注 `超表 · N chunks`；实例未安装扩展时自动退回普通 PG 展示。
- 时间分桶用 `time_bucket()`；月度聚合仍走 postgres 方言的 `date_trunc('month', …)`，图表与预测工具无需特化。

## 4. 非关系型能力边界

### MongoDB

- 对象树：database → collection / view。
- 结构：采样 30 条文档推断字段，嵌套对象展开一层（如 `meta.city`）；`_id` 标为主键；不保证覆盖所有文档。索引通过 `$listIndexes` 读取，右键「对象信息」列出 `_id_`（主键）、唯一索引、TTL（`expireAfterSeconds` 归入说明列）等，方法列取 `type`（text / 2dsphere…）否则按 unique 判定；同一面板可直接新建索引（字段 + 唯一 / 稀疏 / TTL）与删除索引（手输索引名确认，`_id_` 拒删），走 `POST /indexes/create` 与 `POST /indexes/drop`，只读连接返回 403。
- 查询：结构化 JSON MQL，`op` = `find | aggregate | count | distinct`；支持 `filter / pipeline / projection / sort / limit / skip / field`。
- 结果：文档行；嵌套值 JSON 序列化，`ResultField.kind = 'json'`；`resultKind = 'documents'`。
- 编辑：结果网格里双击文档行打开编辑对话框，`GET /documents/get` 按 `_id` 取回 EJSON 原文（`{ "$oid" }` / `{ "$date" }`），改完整条替换写回；写回前驱动会把 EJSON 标记还原成真正的 ObjectId / Date，避免把主键或日期存成字符串。只读连接不开放该入口。
- 安全：只读连接拦截 `$out`、`$merge`、`$where`、`$function`、`$accumulator` 及系统诊断管道；聚合管道默认追加 `$limit`。
- 写入：`upsert_document`（有 `_id` 则覆盖，24 位十六进制自动转 ObjectId）、`import_documents` CSV 批量导入、`delete_documents` 按 `_id` 删除；只读连接一律拒绝。
- 不支持：DDL 设计器、结构同步、数据对比、SQL dump、用户权限、SQL 体检/图表工具。

### Redis

- 对象树：DB 索引 → `keys` 伪对象（`rowEstimate = DBSIZE`）；安装 RediSearch 时追加每个 `FT._LIST` 索引为“搜索索引”节点，点击即执行 `FT.SEARCH <index> * LIMIT 0 20`。
- 模块：连接测试读取 `MODULE LIST`，版本串显示为 `Redis 7.4 · JSON/RediSearch/TimeSeries/Bloom`。
- Cluster：连接表单可切「部署形态 = Redis Cluster」，此时只有 `db0`（服务端拒绝 `SELECT`），键总数按所有主节点 `DBSIZE` 汇总，`SCAN` 并发扫全部主节点并合并结果——游标是每节点独立的，只要有节点没扫完就返回非 0 游标，已完成的节点用同一游标再扫只会返回空集，因此翻页不会漏键。版本串追加 `· Cluster N masters`。
- 浏览：`SCAN` 采样，不执行 `KEYS *`；双击键行打开键详情（TYPE / TTL / 规模 / 编码 + 按类型展开的取值，覆盖 string/hash/list/set/zset/stream/JSON/TimeSeries），详情窗口内可删除该键（UNLINK，手输键名确认，只返回真实删除数）；「搜索索引」节点右键可删除索引（FT.DROPINDEX 只移除索引定义，文档保留）；详情窗口还能设置/移除过期时间（EXPIRE / PERSIST）与重命名键（RENAME，目标名已存在时拒绝）；工具栏「新建键」按类型创建 string/hash/list/set/zset（SET/HSET/RPUSH/SADD/ZADD，键已存在则 409 拒绝，可附带 TTL），只读连接不开放；string 键还能在详情里直接改值（SET KEEPTTL 保留原过期时间，非 string 类型拒绝，避免整键被覆盖）；hash 键可双击字段行改值（HSET，字段不存在即新增）并逐字段删除（HDEL）；list/set/zset 可在详情里按成员增删（list 追加到尾部、zset 需数字分数），list 还可双击行按索引改写（LSET）；删空时同样连带删除整键；超过 200 项时详情只展示前 200 条并明确提示截断（set 用 SSCAN 游标扫描，不会整集合拉回内存）。
- 查询：单条命令；支持 String / Hash / List / Set / ZSet / Stream 的常用读取命令。
- 结果：`SCAN` 返回 key 列表；`HGETALL` 返回 field/value；`ZRANGE WITHSCORES` 返回 member/score；`INFO` 解析为 field/value；`FT.SEARCH` 兼容 RESP2 与 RESP3 map 两种回复，统一输出 key/score/字段列。
- 安全：只读连接拦截写命令；`FLUSHALL` / `FLUSHDB` / `CONFIG SET` / `EVAL` / `FCALL` / `SHUTDOWN` / `DEBUG` / `MODULE` 等判为 destructive；未知命令按 write 处理。
- 不支持：DDL、备份、SQL 工具、事务型多命令。

### Neo4j

- 对象树：database → 节点标签 / 关系类型；采样 30 个节点/关系推断属性。
- 查询：Cypher 控制台，支持 `$params`；`EXPLAIN` / `PROFILE` 的计划以 JSON 行返回。
- 结果：节点/关系/路径序列化为 JSON 单元格，`resultKind = 'graph'`；标量查询仍为普通表格。
- 安全：只读连接拦截 `CREATE` / `MERGE` / `SET` / `DELETE` / `DETACH DELETE` / `REMOVE` / `LOAD CSV` / `FOREACH` 及写型 `CALL`（APOC/GDS/非只读 DB 过程）。
- 不支持：DDL、备份、SQL 工具。图视图支持力导向布局、缩放平移、拖动节点、属性面板与搜索高亮；超过 140 个节点自动退回环形布局以保证渲染性能。

### Qdrant / Milvus / Weaviate

- 对象树：collection/class（Qdrant 采样 payload 字段；Milvus 读取 field schema；Weaviate 读取 properties）。
- 查询：JSON，`op = scroll` 浏览；提供 `vector` 或 `text` 时执行相似度检索；Qdrant 支持命名向量 `field`。查询里的 `topK` 是实际取回条数（缺省 10），服务端的 `maxRows` 只作上限，不会被默认值放大；Qdrant scroll 返回的 `next_page_offset` 非空时结果标记为截断，查询结果标签显示「结果已截断」。
- 结果：id、score 与 payload/entity/properties 字段，`resultKind = 'vectors'`。
- 文本检索：`text` 由网关调用 Embedding Provider 转成向量；未配置时可直接传 `vector`。
- 写入：`upsert_document` 单条/批量、`import_documents` CSV 批量导入（id/vector 列可指定）、`delete_documents` 按 id 列表删除。
- 编辑：Qdrant 与 Weaviate 的结果网格可双击整行打开编辑对话框，`GET /documents/get` 读回点/对象原文（含 vector 与 payload/properties），改完走 `upsert_document` 按 id 覆盖写回，向量保持原值；只读连接不开放该入口。Milvus 没有单点读回接口，不开放。
- 建对象：对象树右键菜单「新建集合…／新建索引…」与 `create_collection` / `POST /objects/create` 支持 Qdrant 集合（维度+距离）、Elasticsearch/OpenSearch 索引（mapping 字段）、Weaviate class（属性）、MongoDB 集合、ArangoDB 文档集合或边集合（`edge=true`）；Milvus 需要完整字段与索引定义，明确拒绝。删对象走对象树右键「删除集合…／删除索引…」与 `delete_collection` / `POST /objects/drop`，覆盖同一批引擎，需要手输名字确认，只读连接返回 403。Qdrant 的 payload 索引通过 `GET /collections/{c}` 的 `payload_schema` 显示在「对象信息」里，建索引走 `PUT /collections/{c}/index?wait=true` + `field_schema`（老版的路径写法已被拒绝），删除走 `DELETE /collections/{c}/index/{field}`。不支持 SQL DDL 设计器与备份。
- 字段：Weaviate 的 class 可以在对象信息面板追加 property（`POST /v1/schema/{class}/properties`，类型按 text/int/number/boolean/date 归一），Qdrant 与 Milvus 的 payload 是动态的，无需建字段。
- 导出：查询结果可导出 CSV/JSON/XML（INSERT 脚本仅 SQL 引擎）。

### Cassandra / ScyllaDB

- 对象树：keyspace → table；列、主键/分区键/clustering key。
- 查询：CQL 控制台，支持 `?` 参数；无 JOIN。
- 结果：普通行结果；`resultKind` 缺省为表格。
- 不支持：SQL 工具、DDL 设计器、备份、JOIN、网格编辑（CQL 写入通过控制台语句执行）。

### TDengine

- 连接：taosAdapter REST，默认端口 6041，Basic 认证（root / taosdata）。
- 对象树：database → 超级表（stable）与子表；`DESCRIBE` 读取列与 `TAG` 标记。
- 查询：SQL 控制台（单语句）；支持 `SHOW` / `DESCRIBE` / `SELECT` / `INSERT` / `CREATE STABLE` 等。
- 结果：普通行结果；`resultKind` 缺省为表格。
- 不支持：参数化查询（REST 无预处理）、网格编辑、结构同步、备份。

### Elasticsearch / OpenSearch

- 对象树：索引 → mapping 字段，展示文档数/health。
- 查询：JSON `_search` DSL（`{index, query, body, size}`），默认 `match_all`。
- 结果：`_id`、`_score`、`_source` 字段，`resultKind = 'documents'`；截断按 `hits.total` 判断，取满整页但总数正好等于 `size` 时不算截断，只有总数更多时才在结果栏显示「结果已截断」。
- 写入：`upsert_document` 批量索引、`import_documents` CSV 导入（id 列映射为 `_id`）、`delete_documents` 按 `_id` 删除；不支持 DDL 与备份。
- 编辑：结果网格双击文档行打开编辑对话框，`GET /{index}/_doc/{id}` 读回 `_source` 原文，改完按 `_id` 整条索引写回；文档不存在（404 + `found:false`）与索引不存在分开报错；只读连接仍可读回但不可写回。
- 字段：对象信息面板可给 mapping 追加字段（`PUT /{index}/_mapping`，类型白名单外的输入退回 keyword），Agent 的 `alter_table` 在同一条通道上只允许 `add_column`。
- 导出：结果可导出 CSV/JSON/XML（INSERT 脚本仅 SQL 引擎）。

## 5. 安全模型

只读在网关侧强制执行，不依赖 UI：

- SQL：沿用 `readonlyViolation` 静态分类。
- MQL：`classifyMql` 递归扫描 filter/pipeline/projection/sort，按 `$where` / `$function` / `$out` / `$merge` 等提升风险。
- Redis：`classifyRedis` 按命令表与子命令（CONFIG / ACL / CLUSTER / MEMORY / FUNCTION）分类。
- Cypher：`classifyCypher` 先屏蔽字符串/注释/反引号，再识别写子句与写型过程；`EXPLAIN` 为只读，`PROFILE` 按内部语句定级。
- 向量：`classifyVector` 校验 collection/topK/向量数值，只读检索走 `<=>` 相似度查询或各自 REST；写入通过 `upsert_document`（需 `write` 权限，只读连接拒绝）。
- Agent：`resolveRisk` 对 `run_mql` / `run_redis` 动态取风险；审批弹窗展示结构化查询。
- SQL 专属工具在非 SQL 连接上返回 `UNSUPPORTED_ENGINE`；HTTP 的 DDL / 数据编辑 / 结构同步 / 监控 / 用户 / 备份等路由同样拒绝。例外：`manage_index` 在 MongoDB / Qdrant / ArangoDB 上走 `POST /indexes/*` 的结构化通道（与对象信息面板同一实现），`alter_table` 在 Elasticsearch/OpenSearch / Weaviate 上走 `POST /fields/create` 追加 mapping 字段 / property，`create_collection` / `delete_collection` / `upsert_document` / `delete_documents` / `import_documents` / `write_line_protocol` 也按能力位开放。

## 6. 能力位一览

能力位是 UI 与 Agent 判断「这个引擎能不能做某件事」的唯一依据，不按引擎名硬编码。下表由 `scripts/verify-docs.mjs` 与 `packages/core/src/engines.ts` 逐项比对，改代码忘了改这里会直接失败：

| 能力位 | 引擎 |
|---|---|
| objectLifecycle | arangodb, elasticsearch, mongodb, opensearch, qdrant, weaviate |
| documentWrite | arangodb, elasticsearch, milvus, mongodb, opensearch, qdrant, weaviate |
| indexManage | arangodb, mongodb, qdrant |
| fieldAdd | elasticsearch, opensearch, weaviate |
| recordEdit | arangodb, elasticsearch, mongodb, opensearch, qdrant, weaviate |
| lineProtocolWrite | influxdb |
| transactions | dm, mysql, oracle, postgresql, sqlite, sqlserver |

## 7. 跨请求事务

关系型引擎支持 Navicat 式的 begin / commit / rollback，事务跨越多次 HTTP 请求：

- **支持范围**：MySQL、PostgreSQL、Oracle、SQL Server、SQLite、达梦 DM8（`capabilities.transactions`，UI 与 manager 都按这个能力位判断，不再硬编码引擎名单）。
- **工作方式**：`POST /tx/begin` 用 `sessionId` 开启事务，驱动从连接池签出并**固定一条连接**（SQLite 是单连接，不需要固定但同一时刻只允许一个事务）；之后带同一 `sessionId` 的 `/query` 都走这条连接，`/tx/commit`、`/tx/rollback` 才不会作用到别的连接上。
- **Agent**：`begin_transaction` / `commit_transaction` / `rollback_transaction` 三个工具，事务键是 `agent:<sessionId>`，与 UI 的会话命名空间隔离；事务开启后 `run_sql` 自动带上该键。
- **边界**：只读连接拒绝开启事务（403 `READONLY`）；会话结束后再提交返回 404；`sessionId` 属于别的连接时按普通查询执行，不会报错；关闭连接时该连接的事务会话一并清除；空闲超过 15 分钟（`AIDB_TX_IDLE_MS` 可调）的事务由后台定时器回滚，后续事务操作也会补一次回收，避免长期占用池内连接。
- **内部原子写入**：流水线写入、数据对比的一致快照、传输替换、备份恢复与一致性备份这些内部路径，另外允许复用 MySQL / PostgreSQL 事务驱动的协议兼容别名（`supportsTransactionalWrites()`）：mariadb、oceanbase、tidb、polardb、tdsql、greatsql、goldendb（MySQL 协议）与 timescale、kingbase、opengauss、gaussdb、highgo、vastbase、ivorysql（PostgreSQL 协议）。这些别名与上述六个引擎共用同一事务驱动实现，但产品没有逐个实测它们的交互式事务语义；`capabilities.transactions` 保持只对六个引擎为真，UI 的 `POST /tx/begin` 与 Agent 事务工具不向别名开放。内部调用通过 `beginTransaction` 的 `atomicWrite: true` 开启，并在事务会话上记录该标志，同一会话的后续语句与清理语句沿用固定连接。一致性备份（`dumpDatabase`）同样按 `supportsTransactionalWrites()` 放行别名，并另行走只读备份事务：即使连接设为只读也允许开启，但事务内的每条语句仍逐句做只读校验，只允许读取快照；该会话不写 BEGIN/COMMIT/ROLLBACK 查询历史，也不接受普通 `/query` 或 `/tx/begin` 使用。普通只读连接仍拒绝开启事务（403 `READONLY`）。明确排除：doris、starrocks、gbase8a（MySQL 协议但 `capabilities.ddl` 为假）、duckdb（驱动未实现 TransactionDriver，dialect 为 sqlite 且 `capabilities.ddl` 为假）、cockroachdb（PostgreSQL 协议但默认隔离级别不同，需单独验证）、clickhouse / tdengine / influxdb（分析或时序型，无行级事务）。
- **其它引擎**仍即时提交，不做伪事务包装。

## 8. Agent 工具

工具总数 40：

| 工具 | 作用 |
|---|---|
| `run_mql` | MongoDB 结构化查询（find/aggregate/count/distinct） |
| `run_redis` | 单条 Redis 命令 |
| `run_cypher` | Neo4j / Memgraph / FalkorDB Cypher 查询（支持 `$params`） |
| `run_aql` | ArangoDB AQL 查询（支持 `@bindVar` 与 `@@collection`） |
| `upsert_document` | 批量写入文档/向量点（MongoDB / ArangoDB / Qdrant / Weaviate / Milvus / ES / OpenSearch） |
| `write_line_protocol` | InfluxDB 行协议写入（v3 的 SQL 只读，时间戳用纳秒） |
| `delete_documents` | 按 id 列表删除文档/向量点/搜索文档（ArangoDB 用 `_key`） |
| `import_documents` | CSV 批量导入文档/向量点（含 ArangoDB，id 列映射为 `_key`） |
| `create_collection` | 创建向量集合 / 搜索索引 / Weaviate class / MongoDB 集合 |
| `delete_collection` | 删除向量集合 / 搜索索引 / Weaviate class / MongoDB 集合（需 `confirm` 原样重复名字） |
| `run_cql` | Cassandra / ScyllaDB CQL（支持 `?` 参数） |
| `vector_search` | pgvector / Qdrant / Milvus / Weaviate 向量检索（text 走 Embedding） |
| `search_index` | Elasticsearch / OpenSearch `_search` JSON DSL |

系统提示会注入 `model=` 与 `queryLanguage=`，并按连接语言切换规则：SQL 连接保留审计/图表/EXPLAIN 等规则；MongoDB/Redis/Neo4j 连接改为对应查询规则，并明确禁止输出 SQL。

## 9. UI 行为

- 连接表单由 `EngineMeta` 驱动默认端口、默认用户名、默认数据库与限制；MongoDB/Redis/Neo4j 显示“数据库 / DB 索引”字段。
- 对象树按查询语言渲染：SQL 连接（含 TDengine）显示表/视图与完整右键菜单；MongoDB 显示“集合”；Redis 显示“键空间”（安装 RediSearch 时追加“搜索索引”）；Cassandra/ScyllaDB 显示“表”；Neo4j/Memgraph/FalkorDB 显示“标签”、ArangoDB 显示“集合”；Qdrant/Milvus/Weaviate 显示“向量集合”；Elasticsearch/OpenSearch 显示“索引”。非关系型保留打开、查询、导出结果、AI 解释、刷新、复制；支持对象生命周期的引擎（Qdrant、Elasticsearch/OpenSearch、Weaviate、MongoDB、ArangoDB）在集合文件夹上多一项「新建集合…／新建索引…」，在集合节点上多一项「删除集合…／删除索引…」；Redis 的「搜索索引」节点同样提供「删除索引…」；已读到索引、支持建删索引或可追加字段的对象多一项「对象信息」，可在面板里建删索引或追加字段。
- 查询窗口按语言切换：SQL 连接保留美化、EXPLAIN、查询构建器、图表、SQL 文件；MongoDB/Redis/Neo4j/向量库/搜索索引显示 JSON/命令/Cypher 提示并隐藏 SQL 专属按钮。
- 图查询结果为 `resultKind=graph` 时，结果区提供“表格 / 图”切换；图视图为基础环形布局，悬停节点可查看属性。
- PostgreSQL / Qdrant / Milvus 的查询工具栏提供“向量检索”面板：选择表/集合与向量字段，输入文本（走 Embedding）或向量 JSON、TopK，结果直接进入 DataGrid。
- `openData` 对非关系型自动改为打开查询标签：MongoDB 预填 `{collection, op:'find', filter:{}, limit:100}`，Redis 预填 `SCAN 0 COUNT 100`，Cassandra/ScyllaDB 预填 `SELECT * FROM "ks"."table" LIMIT 100;`，Neo4j 预填 `MATCH (n) RETURN n LIMIT 100`，Qdrant/Milvus/Weaviate 预填 `{collection, op:'scroll', topK:20}`，搜索索引预填 `{index, query:{match_all:{}}, size:100}`。

## 10. 测试与验证矩阵

> 本节区分“代码支持”“测试存在”和“某个 commit 真正跑过”。本次交付的作者环境没有 Docker，**未执行也未声称通过真实引擎测试**。下文的“真实”是指工作流配置为连接真实服务；只有对应 commit 的 workflow run 全绿、且所选环境门控没有变成 skip，才能记为 tested。

### 10.1 工作流与状态定义

| 工作流 | 触发 | 服务与范围 | 验证性质 |
| --- | --- | --- | --- |
| `.github/workflows/ci.yml` | PR、push `main`、`workflow_call` | 无数据库 service container；`npm run verify:ci` 运行常规测试、构建和静态检查 | 常规质量门；真实嵌入式 SQLite/DuckDB + mock/stub/unit/integration |
| `.github/workflows/external-engines.yml` | 仅 `workflow_dispatch` | MySQL 8.4.6、PostgreSQL 17.6、MongoDB 8.0、Redis Stack 7.4；只跑下文列出的文件 | opt-in 真实服务；不是 PR/release 的必经门 |
| `.github/workflows/release.yml` / `publish-mcp.yml` | tag 或 manual dispatch | 复用 `ci.yml`，不启动外部引擎服务 | 不得据此声称外部引擎 tested |
| `scripts/workflows.test.mjs` | 常规 CI 和外部引擎 workflow | 校验 service/env/文件列表/action SHA/权限/版本与政策漂移 | 静态回归；不连接数据库 |

- **真实（manual）**：测试代码连接工作流启动的真实服务；仍需该次 run 提供通过证据。
- **mock/stub**：注入假 pool、客户端、HTTP/TCP 服务或固定响应，不验证对应数据库产品。
- **opt-in**：已有环境变量门控的真实实例测试，但未纳入当前外部引擎 workflow，或虽有服务却未选中该文件。
- **未覆盖**：没有对应的自动化真实实例路径；协议别名注册、驱动工厂单测或功能说明不能替代 live 验证。

### 10.2 外部引擎 workflow 明确选中的真实测试

| 引擎/服务 | 覆盖路径 | 测试文件 | 状态 | 边界 |
| --- | --- | --- | --- | --- |
| MySQL 8.4.6 | 跨请求提交/回滚、Agent 事务、空闲回收、只读 SQL/事务拒绝 | `agent-transaction.test.ts`、`mysql-transaction.test.ts`、`tx-reclaim.test.ts`、`external-engine-readonly.test.ts` | 真实（manual） | 临时 `aidb_tx` 库；不是 MariaDB/MySQL 系厂商兼容性矩阵 |
| PostgreSQL 17.6 | 跨请求提交/回滚、只读 SQL/事务拒绝 | `mysql-transaction.test.ts`、`external-engine-readonly.test.ts` | 真实（manual） | 临时 `aidb_tx` 库；不覆盖 pgvector/TimescaleDB/国产 PG 分支 |
| MongoDB 8.0 | driver contract、HTTP `/schema` + `/query` 管线 | `nosql.test.ts`、`nosql-http.test.ts` | 真实（manual） | 临时 database；写入/索引 HTTP 扩展仍未选中 |
| Redis Stack 7.4 | driver contract、HTTP 管线、JSON/RediSearch/TimeSeries、键详情/增删改/TTL/重命名、索引删除 | `nosql.test.ts`、`nosql-http.test.ts`、`redis-stack.test.ts`、`redis-key.test.ts`、`redis-keys-delete.test.ts` | 真实（manual） | 同一 Stack 服务同时提供 `AIDB_TEST_REDIS_PORT` 与 `AIDB_TEST_REDIS_STACK_PORT`；文件串行运行；不覆盖 Cluster 或遗留对账门控 |

工作流为每个所选文件设置非空端口/密码，所有 `uses` 与常规 CI 一样固定到 action commit SHA，workflow/job 仅授予 `contents: read`，不读取仓库 secrets。服务密码是 disposable container 凭据，不是生产凭据。

### 10.3 常规 CI 中的嵌入式与 mock 测试

| 范围 | 测试文件 | 状态 | 不能据此声称 |
| --- | --- | --- | --- |
| SQLite 事务 | `sqlite-transaction.test.ts`、`agent-tx-readonly.test.ts` 及常规 gateway integration | 真实嵌入式文件数据库 | 外部 SQL 引擎事务兼容性 |
| DuckDB | `duckdb.test.ts` | 真实嵌入式引擎 | 云数仓或 MySQL/PG 方言兼容性 |
| MySQL 元数据 | `mysql-metadata.test.ts` | mock pool | 真实 MySQL/MariaDB/兼容厂商元数据 |
| PostgreSQL 元数据 | `postgres-metadata.test.ts` | mock pool | 真实 PG/兼容厂商元数据 |
| Oracle 元数据 | `oracle-metadata.test.ts` | mock pool | Oracle 11g/12c/19c/21c/23ai 实机兼容 |
| Redis Cluster | `redis-cluster.test.ts` | mock cluster nodes | 真实 Cluster 拓扑、故障转移、跨槽扫描 |
| Cassandra 2.x 元数据 | `cassandra-legacy.test.ts` | mock client | Cassandra/ScyllaDB 实机元数据 |
| ClickHouse 超时 | `clickhouse-timeout.test.ts` | 本地 HTTP stub | 真实 ClickHouse 查询/计划/版本兼容 |
| Redis/FalkorDB/DM 超时 | `query-timeout.test.ts` | 假 Redis TCP 服务 + 超时 helper | 对应真实服务器的超时与连接回收 |
| TLS 参数映射 | `ssl.test.ts` | unit/stub dispatcher | 真实 TLS 握手、证书轮换或各产品 TLS 支持 |

其余没有 `AIDB_TEST_*` 门控的 gateway 测试由常规 CI 执行；它们可能是 unit、integration 或 mock，不能因为“未 skip”就标成外部引擎 live tested。

### 10.4 已有真实实例门控、但当前 workflow 未覆盖

| 引擎/范围 | 测试文件 | 门控变量 | 状态与原因 |
| --- | --- | --- | --- |
| MongoDB 写入/索引 HTTP | `mongo-write.test.ts`、`mongo-index-http.test.ts` | `AIDB_TEST_MONGO_PORT` | opt-in；manual workflow 有 Mongo 服务但未选中这些扩展 |
| Oracle 事务 | `oracle-transaction.test.ts` | `AIDB_TEST_ORACLE_PORT`、`AIDB_TEST_ORACLE_USER`、`AIDB_TEST_ORACLE_PASSWORD`、`AIDB_TEST_ORACLE_SERVICE` | opt-in / 未覆盖；需自带 Oracle、Thin/Instant Client 与许可，未放入 CI |
| 达梦 DM8 与事务 | `dm.test.ts`、`dm-transaction.test.ts` | `AIDB_TEST_DM_PORT`、`AIDB_TEST_DM_TX_PORT`、`AIDB_TEST_DM_PASSWORD` | opt-in / 未覆盖；需初始化 DM8 且使用 `NODE_OPTIONS=--openssl-legacy-provider`，未使用社区镜像作 CI 承诺 |
| SQL Server 事务 | `sqlserver-transaction.test.ts` | `AIDB_TEST_SQLSERVER_PORT`、`AIDB_TEST_SQLSERVER_PASSWORD`、`AIDB_TEST_SQLSERVER_DB` | opt-in / 未覆盖；需自带 SQL Server 实例 |
| SSH 隧道 | `ssh.test.ts` | `AIDB_TEST_SSH_PORT`、`AIDB_TEST_SSH_TARGET_HOST`、`AIDB_TEST_SSH_TARGET_PORT`、`AIDB_TEST_SSH_USER`、`AIDB_TEST_SSH_PASSWORD`、`AIDB_TEST_SSH_KEY`、`AIDB_TEST_MYSQL_PASSWORD` | opt-in / 未覆盖；需 sshd、目标 MySQL 与密钥/密码 fixture |
| Redis 遗留对账 | `recon-redis.test.ts` | `AIDB_REDIS_TEST=1`、`AIDB_REDIS_PORT`、`AIDB_REDIS_PASSWORD` | opt-in / 未覆盖；独立遗留门控，默认密码逻辑与当前无认证 Stack 服务不兼容，未擅自改测试契约 |
| TimescaleDB | `timescale.test.ts` | `AIDB_TEST_TIMESCALE_PORT` | opt-in；复用 PG 协议，但超表扩展未由当前 PG 服务验证 |
| openGauss / Vastbase 认证 live | `gauss-live.test.ts` | `AIDB_TEST_OPENGAUSS_PORT`、`AIDB_TEST_VASTBASE_PORT`（另支持 `_USER` / `_PASSWORD` / `_DATABASE`） | opt-in / 未覆盖；无官方可公开 self-host 镜像（openGauss 安装依赖主机前置，Vastbase 商用授权），由使用者自带实例 |
| pgvector + Embedding | `pgvector.test.ts` | `AIDB_TEST_PGVECTOR_PORT` | opt-in；需要扩展与 embedding 配置 |
| Qdrant | `qdrant.test.ts`、`qdrant-index.test.ts`、`create-object.test.ts`、`export-nosql.test.ts`、`import-documents.test.ts`、`record-edit.test.ts` | `AIDB_TEST_QDRANT_PORT` | opt-in；未加入 service matrix |
| Elasticsearch | `elasticsearch.test.ts`、`create-object.test.ts`、`field-add.test.ts`、`import-documents.test.ts`、`record-edit.test.ts` | `AIDB_TEST_ELASTICSEARCH_PORT` | opt-in；混合文件还要求 Qdrant/Weaviate/Arango 的对应端口 |
| Weaviate | `weaviate.test.ts`、`create-object.test.ts`、`field-add.test.ts`、`record-edit.test.ts` | `AIDB_TEST_WEAVIATE_PORT` | opt-in；混合文件需同时满足其他服务门控 |
| ArangoDB | `arangodb.test.ts`、`arango-index.test.ts`、`arango-write.test.ts`、`create-object.test.ts`、`export-nosql.test.ts`、`record-edit.test.ts` | `AIDB_TEST_ARANGO_PORT`、`AIDB_TEST_ARANGO_PASSWORD` | opt-in；混合文件按各 test 的 skip 条件启用 |
| Neo4j | `neo4j.test.ts`、`neo4j-http.test.ts` | `AIDB_TEST_NEO4J_PORT`、`AIDB_TEST_NEO4J_PASSWORD` | opt-in |
| Memgraph | `memgraph.test.ts` | `AIDB_TEST_MEMGRAPH_PORT` | opt-in |
| Cassandra | `cassandra.test.ts` | `AIDB_TEST_CASSANDRA_PORT` | opt-in；ScyllaDB 无独立 live 门控 |
| FalkorDB | `falkordb.test.ts` | `AIDB_TEST_FALKORDB_PORT` | opt-in |
| InfluxDB 3 | `influxdb.test.ts`、`influx-write.test.ts` | `AIDB_TEST_INFLUXDB_PORT`（写入文件另含 Mongo 门控） | opt-in；需按测试初始化 3.x 服务 |
| TDengine | `tdengine.test.ts` | `AIDB_TEST_TDENGINE_PORT`、`AIDB_TEST_TDENGINE_USER`、`AIDB_TEST_TDENGINE_PASSWORD` | opt-in |
| Milvus | `milvus.test.ts` | `AIDB_TEST_MILVUS_PORT` | opt-in；需 etcd/MinIO 等 standalone 依赖 |
| PostgreSQL `iterateRows` 游标全保真读 | `pg-iterate-rows.test.ts` | `AIDB_TEST_PG_TX_PORT`、`AIDB_TEST_PG_TX_PASSWORD` | opt-in / 未覆盖；workflow 已有 PostgreSQL 服务但未选中该文件，真库读 5000 行未纳入当前 manual 列表 |

### 10.5 明确未覆盖

- ClickHouse 真实实例；Oracle/DM8/SQL Server/SSH 的 CI service；pgvector/TimescaleDB、Qdrant、Elasticsearch/OpenSearch、Weaviate、ArangoDB、Neo4j/Memgraph、Cassandra/ScyllaDB、FalkorDB、InfluxDB、TDengine、Milvus 的当前 workflow 实机路径。
- Redis Cluster 真实拓扑；OpenSearch、ScyllaDB 以及 MySQL/PG 协议别名（MariaDB、CockroachDB、Kingbase、openGauss/GaussDB、OceanBase、TiDB、PolarDB、TDSQL、GreatSQL、GoldenDB、Doris、StarRocks、GBase 8a 等）没有独立产品/版本矩阵。`drivers.test.ts` 只验证工厂路由。
- 当前外部引擎 job 不覆盖真实 TLS 握手、SSH、备份/恢复、导入导出、受限数据库账号、HA/故障转移、性能/容量或多版本升级。常规 CI 的 SQLite 集成测试不能替代这些外部引擎边界。
- 没有 Docker 的本机不得把静态 wiring 检查、mock 通过或测试文件存在写成 live-engine passing。

### 10.6 本地复现

常规非 live 检查：

```bash
npm run test:workflows
npm --workspace @aidb/gateway run typecheck
npm --workspace @aidb/gateway run test
npm run verify:docs
```

有 Docker 时，可启动与 workflow 相同的 pinned 服务（等待就绪后再跑测试）：

```bash
docker run -d --rm --name aidb-ci-mysql -p 3306:3306 -e MYSQL_ROOT_PASSWORD=testpass -e MYSQL_ROOT_HOST=% -e MYSQL_DATABASE=aidb_tx mysql:8.4.6
docker run -d --rm --name aidb-ci-pg -p 5432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=testpass -e POSTGRES_DB=aidb_tx postgres:17.6-alpine
docker run -d --rm --name aidb-ci-mongo -p 27017:27017 -e MONGO_INITDB_DATABASE=aidb_test mongo:8.0.4
docker run -d --rm --name aidb-ci-redis -p 6379:6379 redis/redis-stack-server:7.4.0-v10
```

设置 §10.2 的全部环境变量，再原样运行 `.github/workflows/external-engines.yml` 中 **Run live engine contracts** 的显式文件列表。不要用整个 gateway suite 的结果冒充该矩阵：其他环境门控会继续 skip。opt-in 引擎由使用者提供实例并设置 §10.4 的变量；未设置时 skip 是预期行为，不是通过。

## 11. 已知限制

- 查询超时：MySQL / PostgreSQL / openGauss / GaussDB / ClickHouse / SQL Server / Oracle / Redis / FalkorDB / 达梦按 `queryTimeoutMs` 生效（ClickHouse 用 AbortSignal，SQL Server 用 requestTimeout，Oracle 用 callTimeout；Redis / FalkorDB / 达梦超时后主动断开在途连接）。Redis / FalkorDB 另设 300s 连接级安全上限，避免元数据调用永久挂起；SQLite/DuckDB 为同步执行无法中断。

- MongoDB 结构是采样推断，不能替代模型校验；authSource / replicaSet 可通过在 Host 字段填完整 `mongodb://` URI 传入。
- Redis 键浏览基于 SCAN 采样，超大键空间只展示当前批次；`SELECT` 被拒绝，请用数据库下拉切换 DB。
- Neo4j 结果为 JSON 单元格，带节点/关系/路径的结果会切到交互式图视图（力导向布局、缩放平移、拖动节点、属性面板、搜索高亮，超大图退回环形布局）；属性推断基于 30 个样本，复杂图模型请用 `CALL db.labels()` / `db.schema.visualization()` 核对。
- openGauss/GaussDB 复用 PG 的 `Authentication'R'` 子码做私有认证（`10`=sha256、`11`=md5sha256、`13`=SM3），标准 `pg` 驱动会把 `10` 当成 SCRAM 而直接报 `SASL: Only mechanism(s) SCRAM-SHA-256 are supported`。gateway 对 `gaussdb` / `opengauss` / `vastbase`（Vastbase G100 衍生活跃于 openGauss，默认口令存储即 sha256）改用 `config.stream` 注入的传输层兼容流，报错文案中的产品名按实际连接引擎插值：TCP（可选 SSLRequest + TLS，认证在 TLS 之内）→ 在报文边界上截获 `R/10`、`R/11`、`R/13` 并按 openGauss 的算法回 `PasswordMessage` → 收到 `R/0` 后整条链路转为原样透传，其余认证（`R/3` cleartext、`R/5` md5、SCRAM）与所有正常报文仍由 `pg` 自己处理。`R/10` 覆盖 80/84/144 三种报文体布局与 plain / md5 / sha256 三种口令存储；迭代次数只接受 1..10000000。PBKDF2 轮数的取值分三种：84 字节（协议 3.51）取报文中服务端显式下发的 Int32；144 字节（本兼容流以协议 3.0 握手时真机实际回的形状）取尾部 64 字节 `server_signature` 反推——签名公式为 `hex(HMAC-SHA256(HMAC-SHA256(PBKDF2(pwd, hex(rand), it, 32), label), hex(token)))`，候选迭代全不命中时兜底 10000（= 服务端 GUC `auth_iteration_count` 的默认值，docker 真机 `SHOW` 实证）；80 字节布局直接兜底 10000。历史版本把 144/80 布局的轮数写死为 2048（源自官方 JDBC 文档注释的误传），对真机必然 `28P01`，现已修正。`server_signature` 的 HMAC 字面量按口令存储分两种：sha256 存储用错拼的 `Sever Key`、sm3 存储用拼写正确的 `Server Key`，两者是服务端源码里并存的常量，真机抓包逐迭代对拍证实，不可互相「纠正」。`R/13` SM3（`password_encryption_type=3`）亦已内置：报文体布局与 `R/10` 逐字段同构（口令存储类型恒为 3），推导链唯一摘要替换点是 storedKey = SM3(clientKey)（PBKDF2 仍为 HMAC-SHA1，应答仍由 HMAC-SHA256 推导），迭代次数取法与护栏均与 sha256 分支一致，并有 go-opengauss 官方已知应答 + docker openGauss 真机抓包（官方 JDBC/BouncyCastle 单会话挑战-应答对）作跨实现固定向量。真机验证矩阵见 [docs/37 §11](./37-domestic-db-auth-compat-2026-12-19.md)；`R/11` md5sha256 在真机上未能取证（详见该节）。瀚高安全版（highgo）亦采用国密认证，但字节布局未经真机取证，故不在兼容集合内——遇真机冲突可在服务端把 pg_hba 回退为 `md5`（openGauss 没有 scram-sha-256 认证方法，pg_hba 写它会导致服务端拒绝加载配置）。另因认证前占用同一条流，gauss 连接的「取消查询」不会发出 CancelRequest，而是通过销毁在途连接实现取消（服务端随连接终止查询，与 MySQL/Redis 等引擎同法）。查询超时按 `queryTimeoutMs` 生效（默认 30 秒、恢复脚本放宽到 600 秒）：以服务端 `statement_timeout` 为主，服务端无响应时由客户端看门狗销毁连接兜底。
- 国产分析型（Doris/StarRocks/GBase 8a）只保证查询与浏览，DDL 设计器按能力位关闭。
- 达梦 dmdb 使用 DES-CFB 登录加密，Node 18+ 需要 `--openssl-legacy-provider`；桌面端 Bridge 与 `npm start` 已内置该参数，独立部署请自行添加。登录通信加密缺省跟随 dmdb 上游（`loginEncrypt=true`）；个别实例要求非默认加密配置时，可在连接设置中关闭「登录加密（DM）」（对应连接串 `loginEncrypt=false`，会降低口令传输保护，驱动不做自动降级重试）。DM 方言沿用 Oracle 兼容类型与 `LIMIT` 分页，复杂 PL/SQL、系统表差异仍需按实例验证。
- DuckDB 使用 sqlite 方言的引号/占位符/LIMIT，DDL 设计器关闭；DuckDB 原生模块已随 gateway 打包，但桌面端优先使用系统 Node，回退到 Electron Node 时需按 ABI 验证二进制。
- Qdrant/Milvus/Weaviate 文本检索依赖 Embedding Provider；Qdrant 的 API Key、Milvus/Weaviate 的 Token/API Key 填在密码字段。三者支持批量写入/删除；Qdrant/Weaviate 另支持结果行整条编辑，Milvus 没有单点读回编辑接口。
- pgvector 只支持 PostgreSQL 方言；相似度分数按 `1 - cosine_distance` 返回，metric 以索引定义为准。
- Elasticsearch/OpenSearch 支持 `_search` DSL 与按 ID 写入文档；OpenSearch 复用 Elasticsearch 驱动，个别 API/字段差异需按实例验证。
- Memgraph 复用 Bolt 驱动；不支持 `CALL db.labels()`，标签/关系通过 Cypher 扫描推断；多数据库与系统表能力有限。
- Cassandra/ScyllaDB 只支持 CQL 控制台与 keyspace/table 浏览；无 JOIN、无 DDL 设计器、无写入网格；默认本地数据中心按 `datacenter1` 配置，非默认拓扑需调整。
- Weaviate 检索使用 GraphQL `nearVector`；文本检索需先经 Embedding，未配置时请传向量。
- TDengine 走 taosAdapter REST：无参数化查询、无网格编辑；对象树最多列出 500 个表，超大库请用 SQL 过滤。
- FalkorDB 通过 Redis 协议执行 `GRAPH.QUERY`：参数以 `CYPHER k=v` 前缀内联（驱动已做字面量转义），属性/统计信息来自 `GRAPH.QUERY` 的第二、三段返回；无多图事务与索引管理 UI。
- InfluxDB 3 的 SQL 接口只读，且只有 `iox`/`system`/`information_schema` 三个 schema；建库写数据需用 `influxdb3` CLI 或行协议 API。写数据现在走工具栏「写入行协议」→ `POST /influx/write` → `/api/v3/write_lp?db=…&precision=nanosecond`（纯文本 body，不能复用强制 JSON 的请求封装；失败时把服务端原文透出），只读连接与非 InfluxDB 引擎拒绝。InfluxDB 1.x/2.x 的 Flux/InfluxQL 端点不同，当前只保证 3.x。
- ArangoDB 走 HTTP `/_api/cursor`：AQL 无 DDL 设计器，文档集合与边集合通过 `/_api/collection` 在对象树里新建/删除（边集合靠请求体 `type: 3`，查询参数会被忽略）；`_` 前缀的系统集合既不能创建也不能删除。索引通过 `GET /_api/index?collection=` 显示在「对象信息」里，建索引必须用 `POST /_api/index?collection=<集合>` + body `{type:'inverted', fields:[...]}`（这一版拒绝路径写法与 `unique` / 数字类型，TTL 要求 `expireAfter` 属性），删除按 `collection/编号` 两段路径走；主键索引拒删。写入走 `/_api/document/{collection}?overwriteMode=replace`（带 `_key` 覆盖、不带则插入，`_id`/`_rev` 会被剔除），删除用 `REMOVE … FILTER d._key IN @ids`；批量接口按条目返回错误，遇到非法 `_key` 会抛错而不是静默跳过。文档集合与边集合都按对象树展示，带 `_from`/`_to` 或 path 的结果自动切换图视图；单批上限 1000 行，超出自动 follow-up 并截断。结果网格双击文档行可整条编辑：`_id` 是「集合/键」句柄，前端直接从中拆出集合与键（不必解析 AQL），`GET /_api/document/{集合}/{键}` 读回原文（未命中回 404），保存按 `_key` 覆盖写回。
- 向量/搜索写入已补齐：单条写入、批量导入（CSV）、按 id 删除、结果网格整条记录编辑（MongoDB / Qdrant / Weaviate / Elasticsearch / OpenSearch / ArangoDB），Milvus 没有单点读回接口故不开放编辑。

## 12. 后续路线

| 阶段 | 内容 |
|---|---|
| P1 | 已完成：Neo4j、达梦 DM8、DuckDB、Qdrant、Milvus、pgvector + Embedding |
| P2 | 已完成：Memgraph、Cassandra/ScyllaDB、Weaviate、Elasticsearch/OpenSearch、TDengine、FalkorDB、InfluxDB、ArangoDB、交互式图视图、Redis Stack 模块与 RediSearch 浏览、向量/搜索/文档的批量写入与按 id 删除、CSV 导入、非 SQL 结果导出、集合/索引创建与删除 |
| P3 | 已完成：TimescaleDB（复用 PG 驱动 + 超表标注）；待接：云数仓（Snowflake / BigQuery / Redshift / Databricks）、Db2 / SAP HANA、无 Node 驱动的国产库（神通 / GBase 8s / 崖山 / 虚谷） |

## 13. 关键文件

- 类型与注册：[`packages/core/src/types.ts`](../packages/core/src/types.ts)、[`packages/core/src/engines.ts`](../packages/core/src/engines.ts)
- 结构化查询与安全：[`packages/core/src/query.ts`](../packages/core/src/query.ts)
- 驱动接口：[`apps/gateway/src/drivers/types.ts`](../apps/gateway/src/drivers/types.ts)、[`apps/gateway/src/drivers/index.ts`](../apps/gateway/src/drivers/index.ts)
- 宽列/时序/向量/图/嵌入式/搜索：[`apps/gateway/src/drivers/tdengine.ts`](../apps/gateway/src/drivers/tdengine.ts)、[`cassandra.ts`](../apps/gateway/src/drivers/cassandra.ts)、[`qdrant.ts`](../apps/gateway/src/drivers/qdrant.ts)、[`milvus.ts`](../apps/gateway/src/drivers/milvus.ts)、[`weaviate.ts`](../apps/gateway/src/drivers/weaviate.ts)、[`duckdb.ts`](../apps/gateway/src/drivers/duckdb.ts)、[`elasticsearch.ts`](../apps/gateway/src/drivers/elasticsearch.ts)、[`embeddings.ts`](../apps/gateway/src/embeddings.ts)
- 向量 UI：[`apps/desktop/src/components/VectorSearchPanel.tsx`](../apps/desktop/src/components/VectorSearchPanel.tsx)
- MongoDB / Redis / Neo4j / 达梦：[`mongodb.ts`](../apps/gateway/src/drivers/mongodb.ts)、[`redis.ts`](../apps/gateway/src/drivers/redis.ts)、[`neo4j.ts`](../apps/gateway/src/drivers/neo4j.ts)、[`dm.ts`](../apps/gateway/src/drivers/dm.ts)
- 网关执行管线：[`apps/gateway/src/manager.ts`](../apps/gateway/src/manager.ts)
- Agent 工具：[`packages/core/src/agent/tools.ts`](../packages/core/src/agent/tools.ts)、[`apps/gateway/src/executor.ts`](../apps/gateway/src/executor.ts)
- UI：[`apps/desktop/src/components/ConnectionModal.tsx`](../apps/desktop/src/components/ConnectionModal.tsx)、[`Sidebar.tsx`](../apps/desktop/src/components/Sidebar.tsx)、[`QueryView.tsx`](../apps/desktop/src/components/QueryView.tsx)
