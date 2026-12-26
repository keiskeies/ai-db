import { buildCreateTable, buildInsert, buildSelectTable, engineMeta, engineUsesSchema, type DatabaseSchema, type DialectId, type Engine, type TableInfo } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';
import { supportsRowStream, supportsTransaction, type RowBatch } from '../drivers/types';
import { throwIfAborted } from '../drivers/timeout';
import { connectionSchema, q, tableRef } from './common';

type TransferTableEntry = { table: TableInfo; schema?: string };

/**
 * 把 manager.schema 的分组结果展开成可选择的表项，并回填所属 schema。
 * PostgreSQL/Oracle/SQL Server 等按 schema 分组的引擎里，表自身未必带 schema
 * （驱动 describe 常省略），分组名才是权威归属；目标表查找、DDL 与 SELECT 都依赖它，
 * 否则多 schema 同名表会互相串读串写。不使用 schema 的引擎（SQLite 等）保持为空，
 * 避免把 mongodb/redis 的分组名（default/0）误当成 SQL schema 传给 DDL。
 */
function transferTableEntries(schemas: DatabaseSchema[], engine: Engine): TransferTableEntry[] {
  return schemas.flatMap((group) =>
    group.tables
      .filter((table) => table.type === 'table')
      .map((table) => {
        if (!engineUsesSchema(engine)) return { table, schema: undefined };
        const schema = table.schema ?? group.name;
        return { table: { ...table, schema }, schema };
      }),
  );
}

/**
 * 每条 INSERT 的绑定参数上限（按方言取，协议别名共用）。
 * - sqlite 32766：SQLITE_MAX_VARIABLE_NUMBER 自 3.32 起默认 32766；
 * - postgres 65535：协议 Bind 的参数个数上限；
 * - mysql 65535：预处理语句占位符个数上限（MariaDB 同）；
 * - mssql 2000（硬上限 2100，留余量）；oracle 60000（硬上限 65535，留余量）。
 * 未列出的方言沿用 200 行/批的保守值。
 */
const INSERT_PARAM_LIMIT: Partial<Record<DialectId, number>> = {
  sqlite: 32766,
  postgres: 65535,
  mysql: 65535,
  mssql: 2000,
  oracle: 60000,
};

/**
 * 每次 INSERT 的绑定参数上限（mssql 2100、oracle 65535），单行绑定量为列数。
 * 固定 200 行在宽表（>10 列）上会超限，按引擎动态折算批次；同时不超过 200 行的单批上限。
 */
export function insertBatchSize(engine: Engine, columnCount: number): number {
  const perRow = Math.max(1, columnCount);
  const dialect = engineMeta(engine).dialect;
  const limit = (dialect ? INSERT_PARAM_LIMIT[dialect] : undefined) ?? 200 * perRow;
  return Math.min(200, Math.max(1, Math.floor(limit / perRow)));
}

/**
 * 传输链路专用超时（docs/38 超时数值设计）。传输是全站唯一的长批量任务路径，交互查询的
 * 15~30s 驱动缺省不适用。数值依据——批超时 120s：200 行含 TEXT/BLOB 的 INSERT 在带索引/
 * 触发器的目标端典型 <30s，取 4 倍余量，与导出任务同量级；语句超时 300s：大表 DELETE 与
 * 含索引建表合法地慢；读取超时 600s：仅用于拿不到逐行空闲语义的非流式退化路径，与脚本
 * 执行超时同量级。三者只经 QueryOptions.timeoutMs 交给各驱动既有看门狗消费，不引入新机制。
 */
export const TRANSFER_BATCH_TIMEOUT_MS = 120_000;
export const TRANSFER_STATEMENT_TIMEOUT_MS = 300_000;
export const TRANSFER_READ_TIMEOUT_MS = 600_000;

/**
 * 单表搬运行数硬上限。依据：非流式整读受 64MB 字节预算约束（drivers/types.ts MAX_RESULT_BYTES），
 * 100000 行对应平均每行 ≥640B 的保留预算——大字段表会先触发字节闸（docs/38 T5 使其显性失败），
 * 窄表以行数闸封顶内存。HTTP 契约与 Agent 工具共用此值（capabilities/transfer.json 的 limit.max）。
 */
export const TRANSFER_MAX_LIMIT = 100_000;

// docs/38 T15：连接/池/网络族错误码，连续命中视为「连接疑似不可用」。成员均为仓库内实际
// 存在的码：POOL_TIMEOUT=mysql.ts 池等待；*_TIMEOUT=各驱动看门狗（sqlite.ts:267、dm.ts:121 等）；
// *_NETWORK=HTTP 系驱动网络失败；Node syscall 码判定先例见 connectionProvisioner.ts:158。
// PROTOCOL_CONNECTION_LOST 是 mysql2 原生码，经 mysql.ts:271 的 err.code 透传成立。
// 故意不含 ABORTED——取消是用户意图，不是链路故障。
const CONNECTION_ERROR_CODES = new Set([
  'POOL_TIMEOUT',
  'MYSQL_TIMEOUT',
  'PG_TIMEOUT',
  'DM_TIMEOUT',
  'CLICKHOUSE_TIMEOUT',
  'SQLITE_TIMEOUT',
  'GAUSS_CONNECT_TIMEOUT',
  'GAUSS_SSL_TIMEOUT',
  'GAUSS_STREAM_CLOSED',
  'GAUSS_SSL_REFUSED',
  'ARANGO_NETWORK',
  'CLICKHOUSE_NETWORK',
  'INFLUXDB_NETWORK',
  'MILVUS_NETWORK',
  'QDRANT_NETWORK',
  'WEAVIATE_NETWORK',
  'PROTOCOL_CONNECTION_LOST',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

// MSSQL_ERROR 是 mssql 失败的兜底码，覆盖面过宽，只有消息含超时文案时才计入熔断。
function isConnectionFamilyError(err: any): boolean {
  const code = typeof err?.code === 'string' ? err.code : '';
  if (!code || code === 'ABORTED') return false;
  if (CONNECTION_ERROR_CODES.has(code)) return true;
  return code === 'MSSQL_ERROR' && /timeout|timed out|超时/i.test(String(err?.message ?? ''));
}

// 熔断阈值：连续命中张数。单表内部已有完整超时保护，3 连击基本排除偶发（docs/38 T15）。
const CIRCUIT_BREAK_STREAK = 3;

// 空串归一保留空串的目标列类型族。clob：Oracle/达梦大文本不在 char|text 覆盖内；
// numeric：空串转 NULL，防止驱动把空串推成字符串写进数值列（docs/38 T1 顺带项）。
const EMPTY_STRING_TEXT_TYPES = /char|text|json|uuid|blob|clob|numeric/;

/** 截断来源：rows=行数上限（部分成功，UI 提示）；bytes=字节预算（数据不完整，置 error，docs/38 T5）。 */
export type TransferTruncatedBy = 'rows' | 'bytes';

export interface TransferTableResult {
  table: string;
  /** 所属 schema；仅按 schema 分组的引擎（PostgreSQL/SQL Server/Oracle 等）有值。 */
  schema?: string;
  status: 'ok' | 'error' | 'skipped';
  rows: number;
  created: boolean;
  truncated: boolean;
  /** 截断来源；rows 截断仍为 ok（由 limitReached 提示），bytes 截断必须置 error（防静默丢数据，docs/38 T5）。 */
  truncatedBy?: TransferTruncatedBy | null;
  error?: string;
  code?: string;
}

export interface TransferResult {
  results: TransferTableResult[];
  totalRows: number;
  createdTables: number;
  /** 发生截断（行数或字节闸）的表数；审计与 UI 汇总用（docs/38 T8）。 */
  truncatedTables: number;
}

export type TransferPhase = 'create' | 'read' | 'truncate' | 'write';

export type TransferEvent =
  | { type: 'start'; mode: 'append' | 'replace'; tables: string[] }
  | { type: 'table-start'; table: string; schema?: string; index: number; total: number }
  | { type: 'phase-start'; table: string; schema?: string; phase: TransferPhase }
  | {
      type: 'phase-done';
      table: string;
      schema?: string;
      phase: TransferPhase;
      durationMs: number;
      rows?: number;
      columns?: number;
      skippedColumns?: number;
      batches?: number;
      limitReached?: boolean;
      truncatedBy?: TransferTruncatedBy | null;
      ddl?: string;
    }
  | { type: 'progress'; table: string; schema?: string; rows: number; totalRows: number }
  /** 取消请求到达但当前批/当前事务尚未 settle 时发出（docs/38 T13），UI 据此显示「正在取消…」。 */
  | { type: 'cancelling'; table: string; schema?: string }
  | {
      type: 'table-done';
      table: string;
      schema?: string;
      result: TransferTableResult;
      durationMs: number;
      columns: number;
      skippedColumns: number;
      batches: number;
      limitReached: boolean;
      truncatedBy?: TransferTruncatedBy | null;
    }
  | { type: 'table-error'; table: string; schema?: string; error: string; phase: TransferPhase; durationMs: number; rows: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'done'; result: TransferResult; durationMs: number };

export class TransferAbortedError extends Error {
  code = 'TRANSFER_ABORTED';

  constructor() {
    super('传输已取消');
    this.name = 'TransferAbortedError';
  }
}

/** 批写入失败时带出源表行区间，让用户能直接定位坏行。 */
export class TransferBatchError extends Error {
  code = 'TRANSFER_BATCH_ERROR';
  from: number;
  to: number;
  cause: Error;

  constructor(from: number, to: number, cause: Error) {
    super(`第 ${from}-${to} 行写入失败：${cause?.message ?? cause}`);
    this.name = 'TransferBatchError';
    this.from = from;
    this.to = to;
    this.cause = cause;
  }
}

/**
 * 按表顺序复制数据。replace 模式的事务只覆盖当前表，不提供跨表全局原子性；
 * 已完成提交的表不会因后续表失败或取消而回滚。
 */
export async function transferData(
  store: Store,
  manager: ConnectionManager,
  opts: {
    sourceId: string;
    sourceDatabase?: string;
    targetId: string;
    targetDatabase?: string;
    /** 表选择：裸名匹配所有 schema 的同名表；`schema.table` 精确定位，大小写不敏感；留空=全部表。 */
    tables?: string[];
    mode?: 'append' | 'replace';
    createMissing?: boolean;
    limit?: number;
    onEvent?: (event: TransferEvent) => void;
    shouldAbort?: () => boolean;
    executionId?: string;
    signal?: AbortSignal;
  },
): Promise<TransferResult> {
  const checkAbort = () => {
    if (opts.shouldAbort?.()) throw new TransferAbortedError();
    throwIfAborted(opts.signal);
  };
  const isAbort = (err: unknown) => (
    err instanceof TransferAbortedError
    || (err as { code?: string })?.code === 'ABORTED'
    || opts.shouldAbort?.() === true
    || opts.signal?.aborted === true
  );
  checkAbort();
  const source = store.getConnection(opts.sourceId);
  const target = store.getConnection(opts.targetId);
  if (!source || !target) throw new Error('连接不存在');
  if (target.readonly) throw new Error('目标连接为只读，无法写入');
  const emit = async (event: TransferEvent) => {
    checkAbort();
    opts.onEvent?.(event);
    // 同步驱动（SQLite/DuckDB 等）的批次不产生真实 I/O 等待，整段循环会停在微任务里，
    // SSE 要等到传输结束才出站。让出一个宏任务，进度才能逐条到达客户端。
    if (opts.onEvent) await new Promise<void>((resolve) => setImmediate(resolve));
    checkAbort();
  };
  const [sourceSchemas, targetSchemas] = await Promise.all([
    manager.schema(opts.sourceId, opts.sourceDatabase, true),
    manager.schema(opts.targetId, opts.targetDatabase, true),
  ]);
  checkAbort();
  const sourceTables = transferTableEntries(sourceSchemas, source.engine);
  const requested = opts.tables?.length ? new Set(opts.tables.map((name) => name.trim().toLowerCase())) : null;
  const selected = requested
    ? sourceTables.filter((entry) => {
        const name = entry.table.name.toLowerCase();
        if (requested.has(name)) return true;
        return entry.schema !== undefined && requested.has(`${entry.schema.toLowerCase()}.${name}`);
      })
    : sourceTables;
  if (!selected.length) throw new Error('没有可传输的表');
  // docs/38 T6：显式越界不再静默夹逼——status/code 由 server 侧 httpErrorBody 透传为 400。
  if (opts.limit !== undefined && opts.limit > TRANSFER_MAX_LIMIT) {
    throw Object.assign(new Error(`每表行数上限最大为 ${TRANSFER_MAX_LIMIT}，当前传入 ${opts.limit}`), { code: 'LIMIT_OUT_OF_RANGE', status: 400 });
  }
  // 未传 = 全量语义：仍由行数闸（TRANSFER_MAX_LIMIT）与 T5 字节闸双重封顶。
  const maxRows = Math.min(TRANSFER_MAX_LIMIT, Math.max(1, opts.limit ?? TRANSFER_MAX_LIMIT));
  const mode = opts.mode === 'replace' ? 'replace' : 'append';
  const results: TransferTableResult[] = [];
  const started = Date.now();
  // docs/38 T15：连接族失败跨表熔断计数。连接已死时逐表硬试会空转到数十分钟。
  let connErrStreak = 0;
  let circuitBroken = false;
  let circuitSkipMessage = '';
  const noteConnFailure = (err: any, tableIndex: number) => {
    if (!isConnectionFamilyError(err)) {
      connErrStreak = 0;
      return;
    }
    connErrStreak += 1;
    if (connErrStreak >= CIRCUIT_BREAK_STREAK && !circuitBroken) {
      circuitBroken = true;
      circuitSkipMessage = `源/目标连接疑似不可用，已跳过剩余 ${selected.length - tableIndex - 1} 张表`;
    }
  };
  // 目标端是否按 schema 寻址：schema 引擎按「与源同名 schema」落表，源无 schema 时用目标默认 schema。
  const targetUsesSchema = engineUsesSchema(target.engine);
  await emit({ type: 'start', mode, tables: selected.map((entry) => entry.table.name) });

  for (let index = 0; index < selected.length; index += 1) {
    checkAbort();
    const srcEntry = selected[index];
    const srcTable = srcEntry.table;
    const srcSchema = srcEntry.schema;
    const desiredTargetSchema = targetUsesSchema ? (srcSchema ?? connectionSchema(target)) : undefined;
    // 事件沿用裸表名（旧客户端/测试契约），schema 只作为附加字段出现。
    const schemaTag = srcSchema ? { schema: srcSchema } : {};
    // docs/38 T15：熔断打开后剩余表不再执行，统一置 skipped（状态枚举与 UI 计数已就绪）。
    if (circuitBroken) {
      results.push({
        table: srcTable.name,
        ...schemaTag,
        status: 'skipped',
        rows: 0,
        created: false,
        truncated: false,
        truncatedBy: null,
        error: circuitSkipMessage,
        code: 'CIRCUIT_SKIPPED',
      });
      continue;
    }
    const tableStarted = Date.now();
    let created = false;
    let truncated = false;
    // docs/38 契约#2：截断来源描述源端读取，目标回滚不回置它。
    let truncatedBy: TransferTruncatedBy | null = null;
    // docs/38 T13：每张表至多发一次 cancelling，让 UI 在回滚 settle 前就进入取消态。
    let cancellingEmitted = false;
    const emitCancelling = () => {
      if (cancellingEmitted) return;
      cancellingEmitted = true;
      try {
        // 绕过 emit()：它前后的 checkAbort 在取消已触发时会先抛出，事件永远发不出去。
        opts.onEvent?.({ type: 'cancelling', table: srcTable.name, ...schemaTag });
      } catch {
        // 进度通道故障不能反噬取消/回滚主流程。
      }
    };
    let inserted = 0;
    let phase: TransferPhase = 'read';
    let batches: AsyncGenerator<RowBatch> | undefined;
    let useTx = false;
    let txId = `transfer-${Date.now()}-${index}-${srcTable.name}`;
    const runOpts = (extra: Record<string, unknown> = {}) => ({
      database: opts.targetDatabase,
      // docs/38 T1：传输批/事务语句默认 120s；DDL/DELETE/IDENTITY_INSERT 调用点用 extra 覆盖为 300s。
      // 缺省值必须放在 ...extra 之前，否则调用点的覆盖会失效。
      timeoutMs: TRANSFER_BATCH_TIMEOUT_MS,
      actor: 'user' as const,
      executionId: opts.executionId,
      signal: opts.signal,
      ...extra,
      ...(useTx ? { sessionId: txId, requireTransaction: true, atomicWrite: true as const } : {}),
    });
    let txBeginAttempted = false;
    let committed = false;
    let txRollbackAttempted = false;
    const rollbackTx = async (context: '取消' | '失败') => {
      if (!txBeginAttempted || committed || txRollbackAttempted) return;
      txRollbackAttempted = true;
      try {
        await manager.rollbackTransaction(txId, 'user');
        truncated = false;
        created = false;
      } catch (rollbackErr: any) {
        throw Object.assign(new Error(`传输${context}后回滚失败：${rollbackErr?.message ?? rollbackErr}`), { code: 'TRANSFER_ROLLBACK_FAILED', cause: rollbackErr });
      }
    };
    await emit({ type: 'table-start', table: srcTable.name, ...schemaTag, index, total: selected.length });
    try {
      // 目标表必须按 (schema, name) 匹配：不同 schema 下的同名表不能互相顶替。
      let targetTable = transferTableEntries(targetSchemas, target.engine).find(
        (entry) => entry.table.name.toLowerCase() === srcTable.name.toLowerCase()
          && entry.schema?.toLowerCase() === desiredTargetSchema?.toLowerCase(),
      )?.table;
      if (!targetTable) {
        if (opts.createMissing === false) throw new Error('目标缺少该表');
        // 新建 SQL Server 身份列表时，连 CREATE 也放进同一事务；未提交结构不会
        // 被池化 schema 查询看到，因此直接用已校验的源列元数据，避免另开连接刷新。
        const createsIdentityTable = target.engine === 'sqlserver' && (srcTable.columns ?? []).some((column) => column.autoIncrement);
        if (createsIdentityTable) {
          let canCreateTx = false;
          try {
            canCreateTx = supportsTransaction(await manager.rawDriver(opts.targetId));
          } catch {
            // 与下方一致：能力不足时 fail closed，绝不先建表再半途写入。
          }
          checkAbort();
          if (!canCreateTx) {
            throw Object.assign(new Error(`${engineMeta(target.engine).label} 不支持原子身份列传输，已拒绝写入`), { code: 'ATOMIC_TRANSFER_UNSUPPORTED' });
          }
          useTx = true;
          checkAbort();
          txBeginAttempted = true;
          await manager.beginTransaction(txId, opts.targetId, runOpts());
        }
        phase = 'create';
        await emit({ type: 'phase-start', table: srcTable.name, ...schemaTag, phase });
        const createStarted = Date.now();
        const ddl = buildCreateTable(target.engine, {
          table: srcTable.name,
          columns: (srcTable.columns ?? []).map((column) => ({ ...column })),
          indexes: (srcTable.indexes ?? []).filter((index) => !index.primary).map((index) => ({ name: index.name, columns: index.columns, unique: index.unique })),
          schema: desiredTargetSchema,
          comment: srcTable.comment,
        });
        // docs/38 T1：DDL 与 DELETE 是单发大语句，放宽到 300s；批写走 runOpts 默认 120s。
        await manager.query(opts.targetId, ddl, runOpts({ allowMulti: true, autoLimit: false, timeoutMs: TRANSFER_STATEMENT_TIMEOUT_MS }));
        checkAbort();
        created = true;
        await emit({
          type: 'phase-done',
          table: srcTable.name,
          ...schemaTag,
          phase,
          durationMs: Date.now() - createStarted,
          columns: srcTable.columns?.length ?? 0,
          ddl,
        });
        if (createsIdentityTable) {
          targetTable = { ...srcTable, schema: desiredTargetSchema };
        } else {
          // docs/38 T15 顺带项：建表后定向单表确认可得时可替代全量重刷；manager/驱动
          // 当前没有 describeTable 级 API（schema 走缓存），保持全量重刷，失败路径行为不变。
          const refreshed = await manager.schema(opts.targetId, opts.targetDatabase, true);
          checkAbort();
          targetTable = transferTableEntries(refreshed, target.engine).find(
            (entry) => entry.table.name.toLowerCase() === srcTable.name.toLowerCase()
              && entry.schema?.toLowerCase() === desiredTargetSchema?.toLowerCase(),
          )?.table;
          if (!targetTable) throw new Error('目标表创建后仍未找到');
        }
      }

      phase = 'read';
      await emit({ type: 'phase-start', table: srcTable.name, ...schemaTag, phase });
      const readStarted = Date.now();
      const sourceSql = buildSelectTable(source.engine, srcTable.name, {
        schema: srcSchema,
      });
      // 流式驱动逐批读源表：整表 LONGTEXT 不再一次性进堆（maxRows 只是取回后 slice，
      // 挡不住驱动层全量缓冲）。不支持流式的驱动保持整批读的老路径。
      const sourceDriver = await manager.rawDriver(opts.sourceId);
      const streamed = supportsRowStream(sourceDriver);
      batches = streamed
        // 流式读不传 timeoutMs：驱动把 iterateRows 的 timeoutMs 当逐行空闲看门狗
        // （mysql.ts:607 缺省即 30s 空闲），流式路径要的就是这个语义，READ 总时长预算
        // 只约束非流式整读。executionId 透传供取消点名掐断源端长读连接（T14 接线）。
        ? sourceDriver.iterateRows(sourceSql, [], { database: opts.sourceDatabase, maxRows, executionId: opts.executionId, signal: opts.signal })
        : (async function* (): AsyncGenerator<RowBatch> {
            const sourceBatch = await manager.query(opts.sourceId, sourceSql, {
              database: opts.sourceDatabase,
              maxRows,
              // docs/38 T1：非流式整读给 600s；此前缺省被 timeout.ts 的 30s 兜底腰斩。
              timeoutMs: TRANSFER_READ_TIMEOUT_MS,
              allowMulti: false,
              autoLimit: false,
              actor: 'user',
              executionId: opts.executionId,
              signal: opts.signal,
            });
            checkAbort();
            const set = sourceBatch.sets[0];
            if (!set) throw new Error('源表没有返回结果');
            // docs/38 T5：truncated 来自驱动内部双闸（行数 maxRows / 64MB 字节预算，
            // mysql.ts:255、postgres.ts:495、sqlite.ts:137 同构；transfer 传 autoLimit:false，
            // 此处不会是 autoLimit 改写）。QueryResult 不带截断原因，按行数区分两闸：
            // 行数读满=行数闸；未满=字节闸先触发，数据不完整——append 是少拷、replace
            // 是先清后少拷，都必须显性失败，宁可报错不可静默丢数据。
            if (set.truncated) {
              if (set.rows.length >= maxRows) truncatedBy = 'rows';
              else {
                truncatedBy = 'bytes';
                throw Object.assign(new Error('源表超过单次整读上限（64MB/10 万行），请缩小 limit 或改用支持流式的源引擎（MySQL/PostgreSQL）'), { code: 'TRANSFER_SOURCE_TRUNCATED' });
              }
            }
            yield { columns: set.columns, rows: set.rows };
          })();
      const activeBatches = batches;
      let readFailed = false;
      try {
        const first = await activeBatches.next();
        checkAbort();
        const firstBatch: RowBatch = first.done ? { columns: [], rows: [] } : first.value;
        const sourceColumns = firstBatch.columns.map((column) => column.name);
        await emit({
          type: 'phase-done',
          table: srcTable.name,
          ...schemaTag,
          phase,
          durationMs: Date.now() - readStarted,
          rows: streamed ? undefined : firstBatch.rows.length,
          columns: sourceColumns.length,
          // 流式读在首批时还不知道会不会读满上限，limitReached 由 table-done 给出。
          limitReached: streamed ? undefined : firstBatch.rows.length >= maxRows,
          truncatedBy: streamed ? undefined : truncatedBy,
        });
        const targetColumnNames = new Map((targetTable.columns ?? []).map((column) => [column.name.toLowerCase(), column.name]));
        const columns = targetColumnNames.size ? sourceColumns.filter((column) => targetColumnNames.has(column.toLowerCase())) : sourceColumns;
        if (!columns.length) throw new Error('源表与目标表没有同名列');
        const insertColumns = columns.map((column) => targetColumnNames.get(column.toLowerCase()) ?? column);
        const skippedColumns = sourceColumns.length - columns.length;
        const targetRef = tableRef(target, targetTable);

        // replace 模式把 DELETE + INSERT 放同一事务里；SQL Server 显式写入身份列时
        // 也必须固定会话，否则池化请求可能把 SET/INSERT/OFF 拆到不同物理连接。
        let canTx = false;
        try {
          canTx = supportsTransaction(await manager.rawDriver(opts.targetId));
        } catch {
          // 目标连接不可用会在执行时报错，这里先按不可事务处理。
        }
        checkAbort();
        const identityCol = (targetTable.columns ?? []).find((column) => column.autoIncrement);
        const identityOn = target.engine === 'sqlserver' && Boolean(identityCol) && columns.some((column) => column.toLowerCase() === identityCol!.name.toLowerCase());
        if (mode === 'replace' && !created && !canTx) {
          throw Object.assign(new Error(`${engineMeta(target.engine).label} 不支持原子替换，请先创建空目标表或使用原生事务工具`), { code: 'ATOMIC_REPLACE_UNSUPPORTED' });
        }
        if (identityOn && !canTx) {
          throw Object.assign(new Error(`${engineMeta(target.engine).label} 不支持原子身份列传输，已拒绝写入`), { code: 'ATOMIC_TRANSFER_UNSUPPORTED' });
        }
        useTx = txBeginAttempted || (mode === 'replace' && !created) || identityOn;

        try {
          if (useTx && !txBeginAttempted) {
            checkAbort();
            txBeginAttempted = true;
            await manager.beginTransaction(txId, opts.targetId, runOpts());
          }
          checkAbort();
          if (mode === 'replace' && !created) {
            phase = 'truncate';
            await emit({ type: 'phase-start', table: srcTable.name, ...schemaTag, phase });
            const truncateStarted = Date.now();
            // docs/38 T1：整表 DELETE 是单发大语句，放宽到 300s。
            await manager.query(opts.targetId, `DELETE FROM ${targetRef}`, runOpts({ allowMulti: false, autoLimit: false, timeoutMs: TRANSFER_STATEMENT_TIMEOUT_MS }));
            checkAbort();
            truncated = true;
            await emit({ type: 'phase-done', table: srcTable.name, ...schemaTag, phase, durationMs: Date.now() - truncateStarted });
          }

          let identityInsertAttempted = false;
          let writeStarted = 0;
          let batchCount = 0;
          let limitReached = false;
          try {
            if (identityOn) {
              // ON 的确认也可能丢失；只要尝试过就在 finally 里补 OFF，不能假定失败即未生效。
              identityInsertAttempted = true;
              checkAbort();
              // docs/38 T1：IDENTITY_INSERT 开关是单发大语句，放宽到 300s。
              await manager.query(opts.targetId, `SET IDENTITY_INSERT ${targetRef} ON`, runOpts({ allowMulti: false, autoLimit: false, timeoutMs: TRANSFER_STATEMENT_TIMEOUT_MS }));
              checkAbort();
            }

            const indexes = columns.map((column) => sourceColumns.indexOf(column));
            const typeOf = new Map((targetTable.columns ?? []).map((c) => [c.name.toLowerCase(), c.type]));
            phase = 'write';
            writeStarted = Date.now();
            await emit({ type: 'phase-start', table: srcTable.name, ...schemaTag, phase });
            let lastProgressAt = 0;
            const batchSize = insertBatchSize(target.engine, columns.length);
            let pending = firstBatch.rows;
            let iteratorDone = first.done;
            let rowOffset = 0;
            for (;;) {
              checkAbort();
              while (pending.length) {
                checkAbort();
                const chunk = pending.slice(0, batchSize);
                pending = pending.slice(batchSize);
                const params: unknown[] = [];
                for (const row of chunk) {
                  // docs/38 T1 顺带：columns.indexOf(column) 在双层行循环里是 O(n²)；
                  // indexes 本身就是每列的取值下标，按下标对齐直接取。
                  for (let ci = 0; ci < columns.length; ci += 1) {
                    const column = columns[ci];
                    const value = row[indexes[ci]];
                    // 空串按目标列类型归一：字符类保留 ''，日期/数字类按 NULL 传递，
                    // 否则 mssql 会推成 varchar(1) 在日期/数字列上直接报错。
                    if (value === '') params.push(EMPTY_STRING_TEXT_TYPES.test(String(typeOf.get(column.toLowerCase()) ?? '').toLowerCase()) ? '' : null);
                    else params.push(value ?? null);
                  }
                }
                const insertSql = buildInsert(target.engine, targetTable.name, insertColumns, chunk.length, connectionSchema(target, targetTable));
                try {
                  await manager.runParams(opts.targetId, insertSql, params, runOpts());
                } catch (err: any) {
                  // 失败下钻到具体批区间：整表报错时用户不知道坏在哪一行。
                  throw new TransferBatchError(rowOffset + 1, rowOffset + chunk.length, err);
                }
                rowOffset += chunk.length;
                inserted += chunk.length;
                batchCount += 1;
                const now = Date.now();
                if (now - lastProgressAt >= 80) {
                  lastProgressAt = now;
                  // 流式读完整表前总数未知：totalRows 给 0，UI 只显示已写行数。
                  await emit({ type: 'progress', table: srcTable.name, ...schemaTag, rows: inserted, totalRows: streamed ? 0 : firstBatch.rows.length });
                }
              }
              if (iteratorDone) break;
              let next: IteratorResult<RowBatch>;
              try {
                next = await activeBatches.next();
              } catch (err) {
                readFailed = true;
                throw err;
              }
              iteratorDone = Boolean(next.done);
              pending = next.done ? [] : next.value.rows;
            }
            limitReached = inserted >= maxRows;
            // docs/38 契约#2：流式路径没有 set.truncated 可看，读满行数上限即行数闸
            // （部分成功语义，与 phase-done 的 limitReached 口径一致）。
            if (streamed && limitReached && !truncatedBy) truncatedBy = 'rows';
            if (streamed) {
              // 流式读绕过 manager.query，补记查询历史，审计口径与老路径一致。
              store.addHistory({
                connectionId: opts.sourceId,
                database: opts.sourceDatabase ?? source.database,
                sql: sourceSql,
                status: 'ok',
                durationMs: Date.now() - readStarted,
                rowCount: inserted,
              });
            }
            await emit({ type: 'progress', table: srcTable.name, ...schemaTag, rows: inserted, totalRows: inserted });
          } finally {
            if (identityInsertAttempted) {
              // 清理语句不能继承已触发的 signal/executionId，否则 manager 会在执行前拒绝 OFF。
              await manager.query(opts.targetId, `SET IDENTITY_INSERT ${targetRef} OFF`, {
                database: opts.targetDatabase,
                // docs/38 T1：清理语句同用单发大语句预算；仍不能带 signal/executionId。
                timeoutMs: TRANSFER_STATEMENT_TIMEOUT_MS,
                actor: 'user',
                sessionId: txId,
                requireTransaction: true,
                allowMulti: false,
                autoLimit: false,
              });
            }
          }

          if (useTx) {
            checkAbort();
            await manager.commitTransaction(txId, 'user');
            committed = true;
          }
          await emit({
            type: 'phase-done',
            table: srcTable.name,
            ...schemaTag,
            phase,
            durationMs: Date.now() - writeStarted,
            rows: inserted,
            batches: batchCount,
            truncatedBy,
          });
          const result: TransferTableResult = { table: srcTable.name, ...schemaTag, status: 'ok', rows: inserted, created, truncated, truncatedBy };
          results.push(result);
          await emit({
            type: 'table-done',
            table: srcTable.name,
            ...schemaTag,
            result,
            durationMs: Date.now() - tableStarted,
            columns: columns.length,
            skippedColumns,
            batches: batchCount,
            limitReached,
            truncatedBy,
          });
        } catch (err: any) {
          if (isAbort(err)) {
            // docs/38 T13：回滚前告诉 UI「正在取消」，回滚顺序保持不变。
            emitCancelling();
            await rollbackTx('取消');
            if (committed) results.push({ table: srcTable.name, ...schemaTag, status: 'ok', rows: inserted, created, truncated });
            throw err instanceof TransferAbortedError ? err : new TransferAbortedError();
          }
          await rollbackTx('失败');
          const message = err?.message ?? '传输失败';
          noteConnFailure(err, index);
          results.push({ table: srcTable.name, ...schemaTag, status: 'error', rows: inserted, created, truncated, error: message, ...(typeof err?.code === 'string' ? { code: err.code } : {}), ...(truncatedBy ? { truncatedBy } : {}) });
          await emit({ type: 'table-error', table: srcTable.name, ...schemaTag, error: message, phase, durationMs: Date.now() - tableStarted, rows: inserted });
        }
      } catch (err: any) {
        if (err?.code === 'TRANSFER_ROLLBACK_FAILED') throw err;
        if (isAbort(err)) {
          emitCancelling();
          throw err instanceof TransferAbortedError ? err : new TransferAbortedError();
        }
        if (streamed && readFailed) {
          store.addHistory({
            connectionId: opts.sourceId,
            database: opts.sourceDatabase ?? source.database,
            sql: sourceSql,
            status: 'error',
            durationMs: Date.now() - readStarted,
            error: err?.message ?? '读取失败',
          });
        }
        const message = err?.message ?? '传输失败';
        noteConnFailure(err, index);
        results.push({ table: srcTable.name, ...schemaTag, status: 'error', rows: inserted, created, truncated, error: message, ...(typeof err?.code === 'string' ? { code: err.code } : {}), ...(truncatedBy ? { truncatedBy } : {}) });
        await emit({ type: 'table-error', table: srcTable.name, ...schemaTag, error: message, phase, durationMs: Date.now() - tableStarted, rows: inserted });
      }
    } catch (err: any) {
      if (err?.code === 'TRANSFER_ROLLBACK_FAILED') throw err;
      if (isAbort(err)) {
        emitCancelling();
        throw err instanceof TransferAbortedError ? err : new TransferAbortedError();
      }
      const message = err?.message ?? '传输失败';
      noteConnFailure(err, index);
      results.push({ table: srcTable.name, ...schemaTag, status: 'error', rows: inserted, created, truncated, error: message, ...(typeof err?.code === 'string' ? { code: err.code } : {}), ...(truncatedBy ? { truncatedBy } : {}) });
      await emit({ type: 'table-error', table: srcTable.name, ...schemaTag, error: message, phase, durationMs: Date.now() - tableStarted, rows: inserted });
    } finally {
      // beginTransaction 的确认丢失也可能已开启事务；任何退出路径都先尝试回滚，
      // 再关闭源端迭代器，避免取消/异常留下目标会话或流式连接。
      try {
        await rollbackTx('失败');
      } finally {
        if (batches) await batches.return(undefined).catch(() => undefined);
      }
    }
  }

  const result = {
    results,
    totalRows: results.reduce((sum, item) => sum + item.rows, 0),
    createdTables: results.filter((item) => item.created).length,
    // docs/38 契约/T8：审计与 UI 汇总用；含 rows 与 bytes 两种截断来源的表。
    truncatedTables: results.filter((item) => item.truncatedBy).length,
  };
  await emit({ type: 'done', result, durationMs: Date.now() - started });
  return result;
}
