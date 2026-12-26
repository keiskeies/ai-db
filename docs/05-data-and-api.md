# AiDB Studio — 数据模型与接口协议

> 版本：v0.4-dev（对应应用 0.0.13） · 关联：[架构](./01-tech-architecture.md) · [Agent](./04-ai-agent-design.md) · [发布记录](./CHANGELOG.md)

## 1. 本地元数据库（Bridge · SQLite）

数据库文件：`<userData>/aidb.db`（桌面：Electron userData；Bridge：`$AIDB_HOME/aidb.db`）。启用 `WAL`、`foreign_keys=ON`、`busy_timeout=5000`。

```sql
CREATE TABLE IF NOT EXISTS connections (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  engine        TEXT NOT NULL, -- 取值见 §2 Engine；不设 CHECK，新增协议别名无需迁移
  color         TEXT NOT NULL DEFAULT 'blue',
  environment   TEXT NOT NULL DEFAULT 'dev' CHECK (environment IN ('dev','staging','prod')),
  group_name    TEXT NOT NULL DEFAULT '默认',
  host          TEXT, port INTEGER, database TEXT,
  username      TEXT,
  secret        TEXT,              -- AES-256-GCM 加密 JSON：password / sshPassword / sshKey
  ssl           INTEGER NOT NULL DEFAULT 0,
  ssh_json      TEXT,
  readonly      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  last_used_at  TEXT
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS query_history (
  id TEXT PRIMARY KEY, connection_id TEXT, database_name TEXT,
  sql TEXT NOT NULL, status TEXT NOT NULL, duration_ms INTEGER,
  row_count INTEGER, error TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_history_conn ON query_history(connection_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY, connection_id TEXT, database TEXT,  -- database: 会话选中的库（连接不再填库名）
  title TEXT NOT NULL DEFAULT '新会话',
  summary TEXT, model TEXT, permission_mode TEXT NOT NULL DEFAULT 'ask',
  status TEXT NOT NULL DEFAULT 'idle',        -- idle|running|done|error|aborted
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,  -- 会话累计输入/输出
  -- 输入卡状态条的数据源：轮次与步数跨会话保留，缓存命中口径为「命中 / (命中+未命中)」
  turns INTEGER DEFAULT 0, steps INTEGER DEFAULT 0,
  cache_hit_tokens INTEGER DEFAULT 0, cache_miss_tokens INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, role TEXT NOT NULL,   -- user|assistant|system
  content TEXT NOT NULL DEFAULT '', blocks_json TEXT,  -- tool_call / tool_result / plan / thinking
  tokens INTEGER, created_at TEXT NOT NULL
);
CREATE INDEX idx_messages_session ON messages(session_id, seq);

CREATE TABLE IF NOT EXISTS tool_runs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT, tool TEXT NOT NULL,
  args_json TEXT, result_json TEXT, status TEXT NOT NULL, risk TEXT,
  approval TEXT, duration_ms INTEGER, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,                    -- global|connection|database|table
  scope_key TEXT NOT NULL DEFAULT '*',
  kind TEXT NOT NULL,                          -- fact|preference|schema|episodic|procedural
  title TEXT NOT NULL, content TEXT NOT NULL,
  tags TEXT, importance REAL NOT NULL DEFAULT 0.5, confidence REAL NOT NULL DEFAULT 0.7,
  source_session TEXT, source_message TEXT,
  pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
  use_count INTEGER DEFAULT 0, last_used_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_mem_scope ON memories(scope_type, scope_key, archived);
CREATE INDEX idx_mem_kind ON memories(kind, importance DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL,    -- user|agent
  connection_id TEXT, database_name TEXT, tool TEXT, sql TEXT,
  risk TEXT, approval TEXT, status TEXT NOT NULL,
  duration_ms INTEGER, meta_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_time ON audit_log(created_at DESC);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
  token_hash TEXT NOT NULL, paired_at TEXT NOT NULL, last_seen_at TEXT,
  revoked INTEGER DEFAULT 0,
  scope TEXT NOT NULL DEFAULT 'full'   -- full|mcp:readonly；旧库通过 ensureColumn 补列
);

CREATE TABLE IF NOT EXISTS backups (
  id TEXT PRIMARY KEY, connection_id TEXT NOT NULL, database_name TEXT,
  path TEXT NOT NULL, format TEXT NOT NULL, bytes INTEGER, label TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_cache (
  connection_id TEXT NOT NULL, database_name TEXT NOT NULL,
  payload TEXT NOT NULL, fetched_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, database_name)
);

CREATE TABLE IF NOT EXISTS snippets (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, sql TEXT NOT NULL,
  tags TEXT, connection_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, connection_id TEXT NOT NULL, database_name TEXT,
  type TEXT NOT NULL CHECK (type IN ('query','backup','pipeline')), sql TEXT, payload TEXT,
  interval_seconds INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT, last_status TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- 数据流处理：定义（JSON spec）与增量断点分开存，断点只在整条成功后回写。
CREATE TABLE IF NOT EXISTS pipelines (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, connection_id TEXT, database_name TEXT,
  spec_json TEXT NOT NULL, state_json TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT, last_status TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- 每次运行一行，steps_json 里带每步状态/耗时/行列数/样本（截断），只保留最近 40 次。
CREATE TABLE IF NOT EXISTS pipeline_runs (
  id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('running','ok','error')),
  trigger TEXT NOT NULL, batch_at TEXT NOT NULL,
  steps_json TEXT, message TEXT, error TEXT, rows_in INTEGER, rows_out INTEGER,
  started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER, created_at TEXT NOT NULL
);
-- HTTP 凭证：密文列由 SecretBox（AES-256-GCM）加密，spec 里只引用 id。
CREATE TABLE IF NOT EXISTS pipeline_credentials (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT, secret TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

-- Agent 业务上下文：表/列的启用状态与业务语义，以及手工维护的 JOIN 关系。
-- 三类合表存储；术语与示例 SQL 不在此表，复用 memories(kind='glossary'|'sql_example')。
CREATE TABLE IF NOT EXISTS agent_context (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  database_name TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('table','column','relation')),
  table_name TEXT NOT NULL,
  column_name TEXT,
  ref_table TEXT, ref_column TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  alias TEXT, description TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_agent_ctx ON agent_context(connection_id, database_name, kind);
CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('feishu','wecom','qq-onebot')),
  config_secret TEXT NOT NULL, summary TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, command TEXT NOT NULL,
  args_json TEXT, env_secret TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- 内置 MCP 使用稳定 id（builtin-filesystem / builtin-git / builtin-web），command 为 builtin:<kind>；
-- args_json 保存授权目录（filesystem/git）或允许域名（web），由启动时的 seed 写入且不覆盖用户配置。
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('report','compare','diff','recon','fix')),
  title TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  schedule_id TEXT,
  origin_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_runs (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  input_json TEXT, steps_json TEXT, result_json TEXT, error TEXT,
  started_at TEXT NOT NULL, finished_at TEXT, duration_ms INTEGER, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_schedules (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  interval_seconds INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  refresh_narrative INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT, last_status TEXT, last_error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

```

### 1.1 仪表板卡片（v0.4）

```sql
CREATE TABLE IF NOT EXISTS dashboard_cards (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,              -- `${connectionId}/${database ?? ''}`，与 database_briefs 同约定
  connection_id TEXT NOT NULL, database_name TEXT,
  title TEXT NOT NULL, sql TEXT NOT NULL,
  chart_type TEXT NOT NULL,             -- ChartType 七种之一
  series_x TEXT, series_y TEXT,         -- 列名提示，缺省时前端按结果推断
  time_column TEXT,                     -- 参与板级时间筛选；NULL = 不参与
  span INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL CHECK (source IN ('ai','favorite','manual')),
  pinned INTEGER NOT NULL DEFAULT 0,    -- 0 草稿（可整批替换）/ 1 用户固定（生成不动）
  last_result_json TEXT, last_run_at TEXT, last_status TEXT, last_error TEXT,
  schema_hash TEXT,                     -- 结构漂移提示
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_dash_cards ON dashboard_cards(scope_key, position);
```

卡片只存 SQL 与上次结果快照（快照落库前行数截到 200），刷新即重新执行；仪表板元数据永远只进本机 `aidb.db`，不写目标库。

## 2. 领域 DTO（`@aidb/core`）

```ts
export type Engine =
  | 'sqlite' | 'mysql' | 'mariadb' | 'postgresql' | 'cockroachdb' | 'sqlserver' | 'oracle' | 'clickhouse'
  | 'mongodb' | 'redis' | 'neo4j' | 'memgraph' | 'cassandra' | 'scylla' | 'dm' | 'qdrant' | 'milvus' | 'weaviate' | 'duckdb' | 'elasticsearch' | 'opensearch' | 'tdengine' | 'falkordb' | 'influxdb' | 'arangodb' | 'timescale'
  | 'kingbase' | 'opengauss' | 'gaussdb' | 'oceanbase' | 'tidb' | 'polardb' | 'tdsql' | 'gbase8a'
  | 'doris' | 'starrocks' | 'highgo' | 'vastbase' | 'ivorysql' | 'greatsql' | 'goldendb';
export type Environment = 'dev' | 'staging' | 'prod';
export type PermissionMode = 'readonly' | 'ask' | 'auto' | 'full';
export type Risk = 'read' | 'write' | 'ddl' | 'destructive';

export interface ConnectionConfig {
  id: string; name: string; engine: Engine; color: string; environment: Environment;
  groupName: string; host?: string; port?: number; database?: string; username?: string;
  hasSecret?: boolean; ssl?: boolean; ssh?: SshConfig; readonly: boolean;
  createdAt: string; updatedAt: string; lastUsedAt?: string;
}

export interface ColumnInfo {
  name: string; type: string; nullable: boolean; defaultValue?: string | null;
  primaryKey: boolean; autoIncrement?: boolean; comment?: string;
}
export interface IndexInfo { name: string; columns: string[]; unique: boolean; primary?: boolean }
export interface ForeignKeyInfo { name?: string; columns: string[]; refTable: string; refColumns: string[]; onDelete?: string }
export interface TableInfo {
  name: string; type: 'table' | 'view'; kind?: 'table' | 'view' | 'collection' | 'key';
  schema?: string; rowEstimate?: number;
  columns?: ColumnInfo[]; indexes?: IndexInfo[]; foreignKeys?: ForeignKeyInfo[]; comment?: string;
}

export interface QueryResult {
  columns: { name: string; type?: string }[];
  rows: unknown[][];
  rowCount: number; durationMs: number; truncated?: boolean;
  messages?: string[]; affected?: number; lastInsertId?: number | string;
}
```

## 3. HTTP API（`/api`，Bearer token）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 公开轻量存活检查：`{ok, status:'alive', version, platform, demoReady}`；不探测磁盘写入 |
| GET | `/health/ready` | 需鉴权的就绪检查：真实探测 SQLite 写入、备份目录可写性与容量，失败返回 503 |
| GET | `/bootstrap` | 一次性初始化：connections、settings(脱敏)、sessions、models、demo 状态 |
| GET/POST | `/connections` | 列表 / 新建 |
| PUT/DELETE | `/connections/:id` | 更新 / 删除 |
| POST | `/connections/:id/test` | 测试连接（不落库） |
| GET | `/connections/:id/databases` | 库/Schema 列表 |
| GET | `/connections/:id/schema?database=` | 全库结构（缓存） |
| GET | `/connections/:id/tables?database=` | 表列表（轻量） |
| POST | `/connections/:id/refresh` | 刷新 schema 缓存 |
| POST | `/search` | 数据库搜索（objects/data/all） |
| POST | `/databases/ops` | `{connectionId, database, op:create|drop|rename, newName?}`；按引擎能力执行 |
| POST | `/tables/ops` | `{connectionId, database?, table, op:ddl|rename|duplicate|truncate|empty|drop|maintenance, newName?, withData?, action?}` |
| POST | `/data/replace` | `{connectionId, database?, table, column, find, replace, where?, preview?}` → `{affected, sql}` |
| GET | `/objects` | 触发器 / 函数 / 序列 / 事件 |
| POST | `/schema/compare` | 两连接结构 diff |
| POST | `/schema/sync` | 执行结构同步语句 |
| POST | `/data/compare` | 要求匹配主键与列集合，按主键逐行比较全部字段；检测值漂移与行数漂移 |
| POST | `/transfer` | 跨连接复制表结构与数据 |
| POST | `/transfer/stream` | **SSE** 同一传输，实时推送逐表阶段、写入行数与耗时；客户端断开即停止后续批次 |
| POST | `/generate` | 生成测试数据（dryRun 预览） |
| GET | `/monitor` | 服务器指标与会话 |
| POST | `/monitor/kill` | 终止会话 |
| GET | `/users` · POST `/users/action` | 用户列表 / 创建 / 删除 / 授权。`GET /users` 直接返回 `UsersResult`；`POST /users/action` 四个动作（含 `list`）统一返回 `{result}`，`list` 的 `result` 与 `GET /users` 同形 |
| GET | `/dictionary` | Markdown / DDL / JSON 字典 |
| GET/POST | `/jobs` · PUT/DELETE `/jobs/:id` | 自动化任务 CRUD；`type=pipeline` 时 `payload={"pipelineIds":[...]}` |
| POST | `/jobs/:id/run` | 立即运行任务 |
| GET/POST | `/pipelines` · PUT/DELETE `/pipelines/:id` | 数据流流水线 CRUD；`spec` 落库前先过 `validatePipelineSpec` |
| GET | `/pipelines/meta` | 步骤目录、Python 可用性、脚本开关 |
| POST | `/pipelines/validate` | 只做契约校验，返回逐条问题 |
| POST | `/pipelines/:id/run` | 同步跑一次，返回带每步状态的运行记录 |
| POST | `/pipelines/:id/stream` | SSE 运行，事件：`run-start` / `step-start` / `step-done` / `step-error` / `done` / `error`；成功、失败、取消都会发 `done`（用 `run.status` 区分），`error` 仅作流级兜底 |
| POST | `/pipelines/:id/trial` | 试运行到第 `index` 步，目标端只渲染 SQL / 请求体 |
| POST | `/pipelines/:id/cancel` · `/pipelines/:id/state/reset` | 取消运行 / 清空增量断点 |
| GET | `/pipelines/:id/runs` · GET `/pipelines/runs/:runId` | 运行历史（每步行数、耗时、样本、预览） |
| GET/POST/DELETE | `/pipelines/credentials` | 接口凭证（密文不出库） |
| POST | `/backups/:id/restore` | 从备份恢复 |
| POST | `/query` | `{connectionId, database?, sql, limit?, offset?, mode?}` → QueryResult。SQL 连接执行 SQL；MongoDB 为 JSON MQL；Redis 为单条命令；Cassandra/ScyllaDB 为 CQL；Qdrant/Milvus/Weaviate 为 JSON 向量查询；Elasticsearch/OpenSearch 为 JSON `_search` 请求 |
| POST | `/vector/search` | `{connectionId, database?, collection, field?, vector?, text?, topK?, filter?}` → `{result}`；pgvector 需 field，Qdrant/Milvus 可选命名向量；text 走 Embedding |
| GET | `/data` | `?connectionId&database&table&limit&offset&orderBy&orderDir&where&count`；`orderBy=a,b&orderDir=asc,desc` 为多列排序（最多 4 列）；不传排序时按主键升序分页；`count=0` 跳过全表 COUNT 并回 `total:-1`（调用方自行决定是否显示总数；桌面端已不再用它做缓存刷新，revalidate 仍带 COUNT 校准行数） |
| POST | `/rows` | `{op:'insert'|'insertMany'|'update'|'delete'|'deleteMany', values?/rows?/key?/keys?}`；未知列返回 `UNKNOWN_COLUMN`，更新/删除必须使用完整主键（否则 `KEY_NOT_PRIMARY` / 无主键 `NO_PRIMARY_KEY`） |
| POST | `/ddl/preview` | 结构化变更 → `{statements: string[]}` |
| POST | `/ddl/execute` | 执行 DDL（审批由 Agent 层负责；手工执行由 UI 确认） |
| POST | `/export` | `{connectionId, sql|table, format, path?}` → `{path, bytes}`；format 支持 csv/json/sql/xml/xlsx |
| POST | `/import` | `{connectionId, table, csv, mapping, hasHeader, delimiter}` → 报告；单次 ≤5000 行，重复目标列返回 `DUPLICATE_COLUMN` |
| GET/POST | `/backups` | 列表 / 创建备份 |
| GET | `/history` | 查询历史（分页/搜索，含 `favorite` 标记） |
| POST | `/history/:id/favorite` | `{favorite: boolean}` 收藏 / 取消收藏 |
| GET | `/audit` | 审计日志；`?format=csv` 导出 |
| GET | `/snippets` · POST/PUT/DELETE | SQL 片段 |
| GET | `/agent/tools` | 工具清单 + JSON Schema（UI 展示） |
| GET | `/capabilities` | 功能能力契约列表（12 个工具箱模块，字段 / 状态 / 对应工具） |
| GET | `/capabilities/:id` | 单个能力契约；未知 id 返回 404 `CAPABILITY_NOT_FOUND` |
| GET | `/commands` | 命令注册表（`title / slots / sources / execution / artifact`） |
| POST | `/commands/:id/runs` | 启动一次命令运行，返回 `{run}`；运行进度走 SSE |
| GET | `/commands/runs/:id` | 运行快照（状态 / 步骤 / 产物 id） |
| GET | `/commands/runs/:id/events` | **SSE** 运行进度、步骤、审批与 `run_finished`；支持 `?after=seq` 重连 |
| POST | `/commands/runs/:id/cancel` | 取消运行 |
| GET | `/artifacts` | 产物列表（`?type=report|compare|diff|recon|fix`） |
| GET | `/artifacts/:id` | 产物规格 `{artifact}` |
| GET | `/artifacts/:id/runs` | 运行历史（最近 20 次） |
| POST | `/artifacts/:id/runs` | 在当前产物上追加一次运行 |
| GET | `/artifacts/:id/export` | `?format=xlsx|pptx`，返回 `{path, rows, bytes}` |
| POST | `/artifacts/:id/deck` | 用已安装 Skill（默认 PPT Master）把报告生成原生 PPTX，返回 `{runId}`；可传 `template` 与 `mode=agent|deterministic` |
| POST | `/artifacts/:id/recon/execute` | 快照后执行 Redis 修复命令（`{confirm:'EXECUTE', steps?}`）；执行后复检 |
| POST | `/artifacts/:id/fix/execute` | 备份后执行修复计划（`{confirm:'EXECUTE', backup:true, steps?}`） |
| GET/POST/DELETE | `/artifacts/:id/schedule` | 读取 / 设置 / 删除产物定时刷新；POST 支持 `notifyChannels` |
| GET/POST | `/notifications/channels` | 通知渠道列表 / 新增（飞书、企微、QQ OneBot；配置加密存储） |
| PUT/DELETE | `/notifications/channels/:id` | 更新 / 删除通知渠道 |
| POST | `/notifications/channels/:id/test` | 发送测试消息 |
| POST | `/bots/:id/events` | 平台回调入口（公开但校验渠道配置）：飞书 URL 验证 / 消息事件、OneBot 消息事件；只读 Agent 回复 |
| GET/POST | `/mcp/servers` | MCP Server 列表 / 新增（stdio 命令、参数、加密环境变量） |
| PUT/DELETE | `/mcp/servers/:id` | 更新 / 删除 MCP Server |
| GET | `/mcp/servers/:id/tools` | 启动 MCP Server 并列出工具 |
| DELETE | `/artifacts/:id` | 删除产物（级联运行记录与定时） |
| GET/POST | `/agent/sessions` | 会话列表 / 新建（`{connectionId?, database?, title?, permissionMode?}`） |
| GET/DELETE | `/agent/sessions/:id` | 会话详情（messages + tool_runs）/ 删除 |
| PATCH | `/agent/sessions/:id` | 更新会话（title / connectionId / database / permissionMode / archived） |
| POST | `/agent/sessions/:id/turns` | **SSE** 发起回合（`{text, mode, attachments, images, connectionId, database}`；database 依次回退到会话记录的库、连接默认库） |
| POST | `/agent/sessions/:id/abort` | 中止 |
| POST | `/agent/approvals/:id` | `{decision, scope}` 审批结果 |
| GET | `/agent/memories` | 记忆列表/搜索（scope/kind/q/limit） |
| POST | `/agent/memories` · PUT/DELETE `/agent/memories/:id` | 记忆管理（含 `glossary` / `sql_example`） |
| POST | `/agent/models` | 按 `{kind, baseUrl, apiKey?}` 拉取服务商模型列表 → `{models, infos, endpoint}`，`infos` 带上下文窗口/输入模态/推理档位（缺省密钥时复用已存密钥） |
| POST | `/agent/attachments` | `{mime, base64}` 上传聊天图片，落盘 `~/.aidb/attachments/` → `{attachment:{id,mime,bytes}}`（JPEG/PNG/GIF/WebP，单张 ≤8MB） |
| GET | `/agent/attachments/:id` | 读取附件二进制；id 限定 `<uuid>.<ext>` 白名单，拒绝路径穿越 |
| GET | `/agent/context` | `?connectionId&database` → `{entries, bundle, active}` 业务上下文 |
| PUT | `/agent/context/entry` | upsert 表/列覆盖（enabled / alias / description） |
| PUT | `/agent/context/relation` | upsert 手工 JOIN 关系（按四元组去重） |
| POST | `/agent/context/bulk` | 批量启用/禁用表 |
| DELETE | `/agent/context/entry/:id` · DELETE `/agent/context` | 删除单条 / 清空该连接（可带 database） |
| GET | `/agent/suggest` | `?connectionId&database&limit=6` → `{suggestions}` 猜你想问；纯本地规则，不查数据、不调模型，离线模式同样可用 |
| GET/PUT | `/settings` | 设置（密钥只写不读） |
| GET | `/search/backends` | 11 个搜索后端目录 + 健康遥测 + `keyStatus`（只返回是否已配置） |
| POST | `/search/query` | `{query, numResults?}` → 聚合结果（并发 fan-out、URL 去重、逐后端报告） |
| POST | `/search/backends/:id/probe` | 用固定查询探测单个后端，返回最新健康状态 |
| POST | `/pair/start` | 桌面发起**移动端**配对：`{connectionIds?, code, expiresIn=60, qrPayload}`；需主令牌。`connectionIds` 为本次配对的连接授权清单（桌面端默认传入当前全部连接），省略时不授权任何连接 |
| POST | `/pair/claim` | 移动端兑换：`{code, deviceName, platform}` → `{token, device, bridge}`；`scope` 服务端硬编码 `device`，忽略请求体，连接访问需管理员授权 |
| POST | `/pair/cli/start` | 桌面发起 **CLI** 配对：`{code, expiresIn=60}`；需主令牌；`features.cli=false` 时 403 |
| POST | `/pair/cli/claim` | CLI 兑换：`{code, deviceName, platform}` → `{token, device}`；`scope` 服务端硬编码 `cli:readonly`，忽略请求体；仅凭码即可兑换（该端点开放） |
| POST | `/devices/mcp` | 桌面端一键接入**本机 MCP**：`{allowWrite?, name?, platform?}` → `{token, device}`；不发码、不走码池，明文 token 仅返回一次；仅 admin 主令牌；`scope` = `mcp:readonly`／`mcp:write`（`allowWrite=true`），由服务端决定；`features.mcp=false` 时 403 |
| GET | `/devices` · DELETE `/devices/:id` | 设备管理（返回 `scope`）；吊销后 token 立即失效 |

移动端、MCP 与 CLI 是**三条隔离链路**：移动端与 CLI 各自独立端点、独立码池（`pairCodes` / `cliPairCodes`）、
各自独立的限流桶，码不能跨端点兑换（跨池一律 `401 PAIR_INVALID`）。MCP 不发配对码：
`mcp:readonly`／`mcp:write` 凭据只由 admin 主令牌经 `POST /devices/mcp` 直接签发。`scope` 从不来自请求体，
调用方无法铸造另一种凭据。

`scope='mcp:readonly'` 的凭据在鉴权中间件被限制为只能访问 `GET /health`、
`GET /agent/tools?for=mcp`、`POST /agent/tools/:name`，其余接口（含 `GET /capabilities`）
返回 `403 SCOPE_DENIED`；桥上另有显式工具白名单 `MCP_READONLY_TOOLS`，挡住被错标为
`risk='read'` 的 `memory_write` 等写状态工具。配对限流按 TCP 远端地址计数、配对码用 CSPRNG、
移动端与 CLI 两个 start 端点均需主令牌。WebSocket 通道拒绝该凭据。详见 [12-bots-and-mcp.md](./12-bots-and-mcp.md) §4.5。

**破坏性变更**：早期未发布的 `@aidb/mcp` 曾向 `/pair/claim` 发送 `scope:'mcp:readonly'`；
现在该端点硬编码受限的 `device` scope，连接访问需管理员显式授权。`POST /pair/mcp/start`、
`POST /pair/mcp/claim` 已删除（一律 404），旧客户端必须改为「桌面端用 admin 主令牌调
`POST /devices/mcp` 取凭据，MCP 客户端直接读取本机凭据」。

### 3.1 认证
- 桌面：Electron 主进程启动内嵌 Bridge 并注入随机会话 token，仅经 IPC 传给渲染层内存；浏览器访问需显式配置 Bearer token。请求头均为 `Authorization: Bearer`。
- 移动：配对得到的设备 token（数据库仅存 SHA-256）；桥重启仍有效；可吊销。默认无连接访问权，管理员需在设备权限中逐项授权；Agent 仅允许 `readonly` / `ask` 模式。数据接口按连接的 `readonly` 属性约束：只读连接拒绝写入，非只读连接可经 `/rows`、`/ddl/execute` 等接口读写（授权连接即获得该连接的读写能力，没有逐设备写开关）。`/agent/memories` 按已授权连接过滤（`global` 记忆为共享作用域），记忆写 / 改 / 删同样校验所属连接；`/artifacts` 只返回来源连接全部已授权的产物，无来源信息的宿主产物对设备不可见。
- CLI（`cli:readonly`）：配对流程同移动端但独立码池；连接列表只回脱敏视图（无 host/凭据/SSH），只能读 schema/表结构与数据，凡带 `body.sql` 的 `/query` `/export` 均逐条校验，写语句直接 `403 READONLY`（含 `--allow-write` 后仍被服务端拒绝）。面向脚本/CI 的凭据永久只读，写能力留给后续受控写 scope。
- 所有请求写审计（读操作仅记录 query 类）。

### 3.2 SSH 主机信任
- SSH 隧道连接前必须验证主机密钥；未配置 `known_hosts` / `hostVerifier` 时直接返回 `SSH_HOST_KEY_UNKNOWN`，不会自动接受。
- 桌面版自动复用用户目录下的 `~/.ssh/known_hosts`（Windows 为 `%USERPROFILE%\\.ssh\\known_hosts`）；独立部署可设置 `AIDB_SSH_KNOWN_HOSTS_FILE` 或 `AIDB_SSH_KNOWN_HOSTS`。
- 私钥路径默认拒绝读取；部署方需通过 `AIDB_SSH_PRIVATE_KEY_FILE` 或 `AIDB_SSH_PRIVATE_KEY_DIRS` 明确授权目录。信任文件和私钥均限制为普通文件、拒绝符号链接并设 1 MiB 上限。
- 桌面版「导入 SSH 私钥」由 Electron 主进程弹出原生选择器，拒绝符号链接/非普通文件并限制为 64 KiB；字节复制到 `userData/ssh-keys` 下的随机文件名（POSIX 目录 `0700`、文件 `0600`），IPC 只返回文件名/路径/大小等元数据。内嵌网关的 `AIDB_SSH_PRIVATE_KEY_DIRS` 追加该受保护目录，同时保留外部显式配置的 `AIDB_SSH_PRIVATE_KEY_FILE/DIRS`；手动路径仍须落在明确授权的根目录内。
- 支持 OpenSSH 明文、通配符、否定模式、非 22 端口和 `|1|` 哈希主机名。首次接入应通过可信渠道核对指纹，不能把未经核对的 `ssh-keyscan` 输出直接视为可信。

### 3.1 仪表板接口（v0.4）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/dashboards/cards?connectionId&database` | `{ supported, limit, cards }`，含上次结果快照 |
| POST | `/dashboards/cards` | 新增（无 `id`）或更新（带 `id`）；非只读语句 400 `DASHBOARD_NOT_READ_ONLY`，引用已禁用表 403 `TABLE_DISABLED`，引用已禁用列 403 `COLUMN_DISABLED`，超 12 张 400 `DASHBOARD_LIMIT` |
| DELETE | `/dashboards/cards/:id` | 删除单卡 |
| POST | `/dashboards/cards/reorder` | `{ ids }` 按数组顺序重写 `position` |
| POST | `/dashboards/refresh` | `{ connectionId, database, cardIds?, range? }` → `{ results, cards }`；并发 2，行上限 2000，时间范围用外层包裹生效，失败的卡保留旧快照 |
| POST | `/dashboards/preview` | `{ connectionId, database, sql }` → `{ preview }`；只读 + 禁用表/列 + 系统目录拒绝 + 200 行试跑，错误放在 `preview.error` 内联返回 |
| POST | `/dashboards/compose` | `{ connectionId, database, prompt }` → 点击需求生成单卡：聚焦 schema + brief/术语/示例 SQL → 模型单条只读聚合 SQL → 试跑与一次自纠；离线退回 brief/指标模板 |
| POST | `/dashboards/generate` | AI 草稿：候选来自 `AI_DB.md` §4/§7 口径 + 收藏 SQL + 表结构推断，逐条试跑通过才入板；只替换 `pinned = 0` |
| DELETE | `/dashboards/drafts` | 丢弃当前库全部草稿，固定卡片不动 |

非 SQL 系引擎（`engineMeta(engine).languages` 不含 `sql`）返回 `supported: false`，前端不出入口。

## 4. 流式事件（SSE / WebSocket 共用）

`POST /agent/sessions/:id/turns` 返回 `text/event-stream`；移动端用 `/ws?token=`，发送 `{type:'turn'|'approval'|'abort', ...}`，接收相同事件。

```ts
type AgentEvent =
  | { type: 'start'; turnId: string; sessionId: string; model: string }
  | { type: 'text_delta'; text: string }
  | { type: 'text_replace'; text: string }   // 模型把工具调用当文本吐出时，用更正后的正文替换已流出的内容
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; callId: string; tool: string; args: unknown; risk: Risk }
  | { type: 'tool_result'; callId: string; result: ToolResult }
  | { type: 'approval_required'; approvalId: string; call: {tool, args, risk, summary, sql?}; expiresIn: number }
  | { type: 'approval_resolved'; approvalId: string; decision: 'allow'|'deny'; scope: 'once'|'session'|'always' }
  | { type: 'plan'; items: { id: string; text: string; status: 'todo'|'doing'|'done' }[] }
  // 上下文压缩的账：layer 分清是回合内中途压还是落库历史回灌前压，limitedBy 说明哪一手先起效。
  // 一次压一刀一个事件，同时落进 blocks，重进会话仍能看到当时压过什么。
  | { type: 'compacted'; layer: 'mid' | 'history'; droppedMessages: number; groups: number; downgraded: number;
      freedTokens: number; keptFrom: number; recovered: boolean; trigger: number; target: number;
      limitedBy?: 'all' | 'target-tokens' | 'count-cap' }
  | { type: 'memory_used'; memories: { id: string; title: string; kind: string }[] }
  | { type: 'suggestions'; items: QuestionSuggestion[] }   // 回合结束后基于本轮实际涉及的表生成的追问建议
  // 单次模型调用的用量。cacheHitTokens/cacheMissTokens 只在服务商真的返回缓存统计时出现，
  // 前端据此隐藏「缓存命中」指标，绝不把「没上报」显示成 0%。
  | { type: 'usage'; tokensIn: number; tokensOut: number; cacheHitTokens?: number; cacheMissTokens?: number; durationMs: number }
  // 回合收尾的累计快照：步数、模型调用数、累计用量、上下文占用与模型耗时（tok/s 的分母）
  | { type: 'turn_usage'; steps: number; modelCalls: number; tokensIn: number; tokensOut: number;
      cacheHitTokens?: number; cacheMissTokens?: number; contextTokens: number; modelDurationMs: number }
  | { type: 'done'; turnId: string; durationMs: number; summary?: string }
  | { type: 'aborted'; turnId: string; reason: string; cause?: 'stalled' | 'user' | 'deadline' }
  | { type: 'error'; code: string; message: string; retryable?: boolean };
```

SSE 帧：具名事件 `event: <type>`，`data: <json>\n\n`；每 15s 心跳注释 `: ping`。

### 4.0 结构变更广播（`/ws` 下行）

`GET /ws?token=` 除回合事件外还推送结构与连接变更事件，与具体回合无关。管理员接收所有连接的事件；设备只接收其当前持久化 ACL 允许的连接，授权撤销会在下一次广播前生效；`mcp:readonly` 凭据不能建立 WebSocket。

```ts
{ type: 'schema_changed'; connectionId: string; cause: 'agent' | 'user'; at: string }
{ type: 'connections_changed'; connectionId: string; change: 'created' | 'updated' | 'deleted'; at: string }
```

- `schema_changed` 触发：任何使 `schema_cache` 失效的操作。SQL 类在 `ConnectionManager.query()` 判定已执行语句含 ddl/destructive 后发射；事务内的 DDL 延迟到 `COMMIT`（`ROLLBACK` 时同样发一次，结构可能已回退）。
- `connections_changed` 触发：连接创建、更新或删除；设备不得借此枚举未授权连接。
- 粒度是连接，不带库：客户端需重载该连接已加载的所有库。
- 不带变更明细；需要明细请用结构对比。
- 未鉴权连接以 code `4401` 关闭，客户端不得重试。

### 4.1 数据传输进度（`POST /transfer/stream`）

```ts
type TransferEvent =
  | { type: 'start'; mode: 'append'|'replace'; tables: string[] }
  | { type: 'table-start'; table: string; schema?: string; index: number; total: number }
  | { type: 'phase-start'; table: string; schema?: string; phase: 'create'|'read'|'truncate'|'write' }
  | { type: 'phase-done'; table: string; schema?: string; phase: 'create'|'read'|'truncate'|'write'; durationMs: number;
      rows?: number; columns?: number; skippedColumns?: number; batches?: number; limitReached?: boolean; ddl?: string
      truncatedBy?: 'rows'|'bytes'|null }
  | { type: 'progress'; table: string; schema?: string; rows: number; totalRows: number }
  | { type: 'cancelling'; table: string; schema?: string }
  | { type: 'table-done'; table: string; schema?: string; result: TransferTableResult; durationMs: number; columns: number; skippedColumns: number; batches: number; limitReached: boolean
      truncatedBy?: 'rows'|'bytes'|null }
  | { type: 'table-error'; table: string; schema?: string; error: string; phase: 'create'|'read'|'truncate'|'write'; durationMs: number; rows: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; result: { results: TransferTableResult[]; totalRows: number; createdTables: number; truncatedTables: number }; durationMs: number };
```

逐表事件与 `TransferTableResult` 的 `table` 始终是裸表名，`schema` 为可选的附加字段（仅按 schema 分组的引擎有值，SQLite 等无 schema 语义）；同一 schema 内不会重复，跨 schema 的同名表由 `schema` 区分。`tables` 选择支持裸名（匹配所有 schema 的同名表）或 `schema.table`（精确定位），大小写不敏感，留空表示全部表；目标按源 schema 对位，源无 schema 时落到目标的默认 schema。

逐表顺序执行，单表失败不阻断后续表；`progress` 每批 200 行且节流到约 80ms。读取阶段最多 100,000 行（`limit` 超过 100000 返回 400 `LIMIT_OUT_OF_RANGE`）：命中行数上限以 `limitReached` + `truncatedBy: rows` 标记（部分成功）；驱动字节预算先触发时以 `truncatedBy: bytes` 标记且该表置 `error`（`TRANSFER_SOURCE_TRUNCATED`——数据不完整必须显性失败，设计见 ./38-transfer-timeout-fixes-2026-12-21.md）。`cancelling` 在取消请求已到达但当前语句尚未 settle 时发出，UI 据此显示「正在取消…」。断开连接会中止尚未发送的批次，审计仍记录已执行部分（含 `truncatedTables`）。

## 5. 权限与审批的持久化
- 会话级 Allow 规则保存在 Bridge 内存（会话结束清除），并镜像到 `settings` 中的 `agent.sessionRules.<sessionId>`（进程重启可恢复 24h）。
- 连接级 Always Allow 保存 `agent.alwaysAllow.<connectionId>`（可撤销）。
- 所有审批结果写入 `audit_log`（`approval` 字段）。

## 6. 移动端本地存储（expo-sqlite）

移动端不存数据库凭据，仅缓存：
- `cache_sessions`, `cache_messages`（最近 30 个会话，离线可读）
- `cache_memories`（当前 scope 的镜像）
- `cache_schema`（按连接）
- 设备 token 存 SecureStore。

## 7. 版本与迁移
- `PRAGMA user_version` 记录 schema 版本（数据流处理这版从 8 升到 9：重建 `jobs` 以放行 `type='pipeline'` 并加 `payload` 列，新增 `pipelines` / `pipeline_runs` / `pipeline_credentials`）。
- `CHECK` 约束改不了 `ALTER`，所以放开枚举取值一律走「建新表 → 搬数据 → 删旧表」的事务重建，见 `store.ts` 的 `migrate()`。
- 迁移脚本数组顺序执行、事务包裹；失败回滚并提示备份路径。
- API 前缀 `/api`；协议版本在 `/health` 返回，UI 不兼容时提示升级。
