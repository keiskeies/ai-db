import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { engineMeta } from '@aidb/core';
import type { ColumnInfo, Engine, ForeignKeyInfo, IndexInfo, QueryResult, TableInfo } from '@aidb/core';
import type { Driver, DriverTestResult, RowBatch, RowStreamDriver, RunOptions } from './types';
import { DbError, estimateRowBytes, estimateValueBytes, MAX_RESULT_BYTES } from './types';
import { wrapSelectLimit } from './sqlCap';
import { nodeTlsOptions } from './ssl';
import { createGaussStreamFactory } from './gauss-sasl';
import { throwIfAborted } from './timeout';

const { Pool: PgPool } = pg;

interface PgField {
  name: string;
  dataTypeID: number;
}
/**
 * 事件式流式 Query：提交前挂 'row' 监听且不带 callback 时，pg 不再把行累积进 result.rows
 * （见 pg/lib/query.js handleRowDescription 的 _accumulateRows 判定）。
 */
interface PgStreamQuery {
  on(event: 'row', listener: (row: Record<string, unknown>, result: { fields: PgField[] }) => void): PgStreamQuery;
  on(event: 'end', listener: (result: { fields: PgField[]; rowCount: number | null }) => void): PgStreamQuery;
  on(event: 'error', listener: (err: any) => void): PgStreamQuery;
}
const PgQuery = (pg as unknown as { Query: new (config: { text: string; values?: unknown[] }) => PgStreamQuery }).Query;

/** 查询默认超时；内省/test 等 pool.query 路径靠池级 statement_timeout 在服务端兜底。 */
const DEFAULT_QUERY_TIMEOUT_MS = 30000;
const METADATA_TIMEOUT_MS = 30000;
/**
 * 全保真流式读取（备份/迁移）的批预算：与 mysql.ts 的同名常量同源对齐——
 * 按字节切批为主（大字段宽表 4MB 就该交给消费方），行数是窄表的辅助上限。
 */
const ROW_BATCH_BYTES = 4 * 1024 * 1024;
const ROW_BATCH_ROWS = 2000;
/** 待 yield 队列里最多暂存几个「已满批」；满则暂停 socket，消费方取走一批才放行。 */
const ROW_QUEUE_BATCHES = 2;
/** 池签出连接上限（排队与建连共用）；pg-pool 超时裸抛 Error，驱动侧包装成 POOL_TIMEOUT。 */
const POOL_CONNECTION_TIMEOUT_MS = 10000;
/** 备份恢复整段脚本的服务端上限（与网关 execScript 的 600s 约定对齐）。 */
const SCRIPT_TIMEOUT_MS = 600000;

/**
 * 走私有 sha256 认证兼容流的引擎集合（docs/37 WP-A）。
 * - opengauss/gaussdb：私有协议 R/10、R/11、R/13（docs/37 §2）。
 * - vastbase：Vastbase G100 衍生活跃于 openGauss，默认口令存储即 sha256，报文布局与
 *   openGauss 一致（openGauss JDBC/连接器同栈佐证）。
 * 集合是「尝试接管认证」而非「强制私有认证」：cleartext/md5 等标准认证仍原样透传，
 * 即便某家发行版布局有出入，失败面也只限私有认证分支，不会伤及标准认证连接。
 * 刻意不含 highgo：瀚高安全版的扩展认证布局未经真机取证，误接管会把可用连接做坏
 * （docs/37 §5 不做清单）；将来取证达标后往本集合加一项即可，无需其它改动。
 */
const GAUSS_COMPAT_ENGINES: readonly Engine[] = ['opengauss', 'gaussdb', 'vastbase'];

export interface PgOptions {
  host: string;
  port: number;
  user: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  sslInsecure?: boolean;
}

const OIDS: Record<number, string> = {
  16: 'boolean',
  17: 'bytea',
  20: 'bigint',
  21: 'smallint',
  23: 'integer',
  25: 'text',
  114: 'json',
  700: 'real',
  701: 'double precision',
  1042: 'char',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1266: 'timetz',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
};

const SYSTEM_SCHEMAS = `('pg_catalog','information_schema')`;

/** int2vector 在 node-postgres 里是字符串（如 "1 3"）；解析成有序 attnum。 */
function indexKeyColumns(indkey: unknown): number[] {
  const raw = Array.isArray(indkey) ? indkey.join(' ') : String(indkey ?? '');
  return raw
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
}

export class PostgresDriver implements RowStreamDriver {
  engine: Engine;
  private pools = new Map<string, Pool>();
  /** 跨请求事务：会话 id → 被固定的池内 client。 */
  private txClients = new Map<string, import('pg').PoolClient>();
  /**
   * 事务内超时后的中毒会话（P2-8）：有值 = 该事务只能 ROLLBACK。
   * PG 的语句超时（57014）会把事务置为 aborted，之后除 ROLLBACK 外都报 25P02；
   * 客户端看门狗到期时语句仍在连接上跑、结果不可信，同样不能继续用。
   * connectionGone=true 表示连接已销毁（看门狗路径）：服务端事务随断开回滚，
   * ROLLBACK 无需发包，直接清理墓碑即可。
   */
  private txPoisoned = new Map<string, { connectionGone: boolean }>();

  constructor(private opts: PgOptions, engine: Engine = 'postgresql') {
    this.engine = engine;
  }

  private pool(database?: string): Pool {
    const key = database ?? this.opts.database ?? 'postgres';
    let pool = this.pools.get(key);
    if (!pool) {
      // openGauss/GaussDB/Vastbase 的 sha256/md5sha256 认证走私有协议（复用 Authentication'R'
      // 的子码 10/11/13），pg-protocol 只会 SCRAM。这里换成自造的 stream 工厂在传输层兼容：
      // TLS 与认证应答都在流内部完成，所以给 pg 的 ssl 必须显式 false（不能再走 requestSsl）。
      const gauss = GAUSS_COMPAT_ENGINES.includes(this.engine);
      pool = new PgPool({
        host: this.opts.host,
        port: this.opts.port,
        user: this.opts.user,
        password: this.opts.password,
        database: key,
        ...(gauss
          ? {
              // SSL 由兼容流在 PG 协议内自己协商（SSLRequest + TLS），所以这里必须显式
              // 关掉 pg 的 SSL：ssl 缺省时 pg 会读 PGSSLMODE 环境变量，一旦为 require 等值
              // pg 会在兼容流外再抢一次 SSLRequest、把首条真实报文当 'S'/'N' 吃掉；
              // PGSSLNEGOTIATION=direct 还会在外面直接套 TLS。两个键都得钉死。
              stream: createGaussStreamFactory({
                host: this.opts.host,
                port: this.opts.port,
                user: this.opts.user,
                password: this.opts.password,
                ssl: this.opts.ssl,
                sslInsecure: this.opts.sslInsecure,
                // 报错文案按用户实际连接的引擎品牌插值（docs/37 WP-A）。
                engineLabel: engineMeta(this.engine).label,
              }),
              ssl: false,
              sslnegotiation: 'postgres' as const,
            }
          : { ssl: nodeTlsOptions(this.opts) }),
        max: 3,
        connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
        // 会话级服务端兜底：内省/test 等直接 pool.query 的路径拿不到 client 句柄，
        // 无法逐句 SET/RESET，靠启动参数让服务端 30s 自动取消（57014）。
        // 用户查询在 runOnClient 里按 opts 覆盖，结束后 RESET 回落到这个默认值。
        statement_timeout: METADATA_TIMEOUT_MS,
        application_name: 'AiDB Studio',
      });
      pool.on('error', () => undefined);
      this.pools.set(key, pool);
    }
    return pool;
  }

  async test(): Promise<DriverTestResult> {
    const started = Date.now();
    try {
      const res = await this.pool().query('SELECT version() AS v');
      return { ok: true, version: res.rows[0]?.v?.split(' ').slice(0, 2).join(' ') ?? 'PostgreSQL', latencyMs: Date.now() - started };
    } catch (err: any) {
      return { ok: false, latencyMs: Date.now() - started, message: err.message };
    }
  }

  async listDatabases(): Promise<string[]> {
    const res = await this.pool().query('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname');
    return res.rows.map((r: { datname: string }) => r.datname);
  }

  async describe(database?: string): Promise<TableInfo[]> {
    const pool = this.pool(database);
    return this.describeWithQuery((sql) => pool.query(sql));
  }

  /** 备份快照专用：所有 catalog 查询都经 runInTransaction 固定到已 BEGIN 的 client。 */
  async describeInTransaction(sessionId: string, _database?: string, opts: RunOptions = {}): Promise<TableInfo[]> {
    if (!this.txClients.has(sessionId)) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    throwIfAborted(opts.signal);
    return this.describeWithQuery(async (sql) => {
      throwIfAborted(opts.signal);
      const result = await this.runInTransaction(sessionId, sql, [], opts);
      throwIfAborted(opts.signal);
      if (result.truncated) throw new DbError('PostgreSQL 事务内结构元数据不完整', { code: 'PG_METADATA_TRUNCATED' });
      return {
        rows: result.rows.map((row) => Object.fromEntries(result.columns.map((column, index) => [column.name, row[index]]))),
      };
    });
  }

  private async describeWithQuery(query: (sql: string) => Promise<{ rows: any[] }>): Promise<TableInfo[]> {
    try {
      // 普通内省可并发占用池连接；事务内由 pg client 队列保证这些查询仍走同一条连接。
      // 列、索引、外键都只是补充信息：Greenplum/Redshift 等 PG 分支可能缺某个系统视图，
      // 不能因为一个查询失败就把整棵对象树判空。
      const empty = { rows: [] as any[] };
      const [tablesRes, columnsRes, indexesRes, attrsRes, fksRes, estRes, genRes] = await Promise.all([
        query(
          `SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ${SYSTEM_SCHEMAS} ORDER BY table_schema, table_name`,
        ),
        query(
          `SELECT table_schema, table_name, column_name, data_type, udt_name, is_nullable, column_default FROM information_schema.columns WHERE table_schema NOT IN ${SYSTEM_SCHEMAS} ORDER BY table_schema, table_name, ordinal_position`,
        ).catch(() => empty),
        // indkey 是索引列 attnum 的有序列表；在 JS 里还原列名与顺序，避免依赖 PG 9.5+ 的 array_position。
        query(`
        SELECT n.nspname AS schema, t.relname AS table, i.relname AS index, ix.indisunique AS unique,
               ix.indisprimary AS primary, ix.indkey AS indkey, ix.indrelid AS relid
        FROM pg_index ix
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname NOT IN ${SYSTEM_SCHEMAS}
        ORDER BY t.relname, i.relname`).catch(() => empty),
        query(`
        SELECT a.attrelid AS relid, a.attnum, a.attname AS column
        FROM pg_attribute a
        JOIN pg_class t ON t.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE a.attnum > 0 AND NOT a.attisdropped AND n.nspname NOT IN ${SYSTEM_SCHEMAS}`).catch(() => empty),
        query(`
        SELECT tc.table_schema AS schema, tc.table_name AS table, tc.constraint_name AS name,
               kcu.column_name AS column, ccu.table_name AS ref_table, ccu.column_name AS ref_column
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
        JOIN information_schema.constraint_column_usage ccu
          ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema NOT IN ${SYSTEM_SCHEMAS}
        ORDER BY tc.table_schema, tc.table_name, tc.constraint_name`).catch(() => empty),
        query(`
        SELECT n.nspname AS schema, c.relname AS table, c.reltuples AS estimate
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}`).catch(() => empty),
        // attidentity 是 PG 10+、attgenerated 是 PG 12+；旧版本会报缺列，
        // 所以单独一条查询，失败只丢自增/生成列标记，不连普通列信息一起丢。
        query(`
        SELECT n.nspname AS schema, c.relname AS table, a.attname AS column, a.attidentity, a.attgenerated
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE a.attnum > 0 AND NOT a.attisdropped
          AND (a.attidentity <> '' OR a.attgenerated <> '')
          AND n.nspname NOT IN ${SYSTEM_SCHEMAS}`).catch(() => empty),
      ]);
      let hypertables: Array<Record<string, any>> = [];
      if (this.engine === 'timescale') {
        try {
          const res = await query(
            'SELECT hypertable_schema, hypertable_name, num_chunks FROM timescaledb_information.hypertables',
          );
          hypertables = res.rows as Array<Record<string, any>>;
        } catch {
          /* 实例未安装 timescaledb 扩展：按普通 PG 展示 */
        }
      }

      const tables = new Map<string, TableInfo>();
      for (const r of tablesRes.rows as Array<Record<string, any>>) {
        const key = `${r.table_schema}.${r.table_name}`;
        tables.set(key, {
          name: r.table_name,
          schema: r.table_schema,
          type: String(r.table_type).includes('VIEW') ? 'view' : 'table',
          columns: [],
          indexes: [],
          foreignKeys: [],
        });
      }
      for (const r of estRes.rows as Array<Record<string, any>>) {
        const t = tables.get(`${r.schema}.${r.table}`);
        if (t) t.rowEstimate = Math.max(0, Math.round(Number(r.estimate)));
      }
      for (const r of hypertables) {
        const t = tables.get(`${r.hypertable_schema}.${r.hypertable_name}`);
        if (t) t.comment = `超表 · ${Number(r.num_chunks ?? 0)} chunks`;
      }
      const attributes = new Map<string, Map<number, string>>();
      for (const r of attrsRes.rows as Array<Record<string, any>>) {
        const relid = String(r.relid);
        const map = attributes.get(relid) ?? new Map<number, string>();
        map.set(Number(r.attnum), String(r.column));
        attributes.set(relid, map);
      }
      const primaryCols = new Map<string, Set<string>>();
      const indexMap = new Map<string, IndexInfo>();
      for (const r of indexesRes.rows as Array<Record<string, any>>) {
        const columns = attributes.get(String(r.relid));
        if (!columns) continue;
        const key = `${r.schema}.${r.table}.${r.index}`;
        let idx = indexMap.get(key);
        if (!idx) {
          idx = { name: r.index, columns: [], unique: Boolean(r.unique), primary: Boolean(r.primary) };
          indexMap.set(key, idx);
        }
        for (const attnum of indexKeyColumns(r.indkey)) {
          const column = columns.get(attnum);
          if (!column) continue;
          idx.columns.push(column);
          if (r.primary) {
            const tableKey = `${r.schema}.${r.table}`;
            const set = primaryCols.get(tableKey) ?? new Set<string>();
            set.add(column);
            primaryCols.set(tableKey, set);
          }
        }
      }
      // PG 10+ 的 identity 列与 PG 12+ 的生成列：结构树与 Agent 需要知道谁是自增。
      const generated = new Map<string, { autoIncrement: boolean; generated?: 'virtual' | 'stored' }>();
      for (const r of genRes.rows as Array<Record<string, any>>) {
        const identity = String(r.attidentity ?? '');
        const expression = String(r.attgenerated ?? '');
        if (!identity && !expression) continue;
        generated.set(`${r.schema}.${r.table}.${r.column}`, {
          autoIncrement: identity === 'a' || identity === 'd',
          generated: expression === 'v' ? 'virtual' : expression === 's' ? 'stored' : undefined,
        });
      }
      for (const r of columnsRes.rows as Array<Record<string, any>>) {
        const t = tables.get(`${r.table_schema}.${r.table_name}`);
        if (!t) continue;
        const pkSet = primaryCols.get(`${r.table_schema}.${r.table_name}`);
        const flag = generated.get(`${r.table_schema}.${r.table_name}.${r.column_name}`);
        (t.columns as ColumnInfo[]).push({
          name: r.column_name,
          type: r.data_type === 'USER-DEFINED' ? r.udt_name : r.data_type,
          nullable: r.is_nullable === 'YES',
          defaultValue: r.column_default ?? null,
          primaryKey: Boolean(pkSet?.has(r.column_name)),
          autoIncrement: flag?.autoIncrement,
          generated: flag?.generated,
        });
      }
      for (const [key, idx] of indexMap) {
        const [schema, table] = key.split('.');
        tables.get(`${schema}.${table}`)?.indexes?.push(idx);
      }
      const fkMap = new Map<string, ForeignKeyInfo>();
      for (const r of fksRes.rows as Array<Record<string, any>>) {
        const key = `${r.schema}.${r.table}.${r.name}`;
        let fk = fkMap.get(key);
        if (!fk) {
          fk = { name: r.name, columns: [], refTable: r.ref_table, refColumns: [] };
          fkMap.set(key, fk);
        }
        fk.columns.push(r.column);
        fk.refColumns.push(r.ref_column);
      }
      for (const [key, fk] of fkMap) {
        const [schema, table] = key.split('.');
        tables.get(`${schema}.${table}`)?.foreignKeys?.push(fk);
      }
      return [...tables.values()];
    } catch (err: any) {
      if (err instanceof DbError) throw err;
      // 池级 statement_timeout 取消（57014）保留超时语义，其余按内省错误上报。
      if (err?.code === '57014') throw new DbError(`PostgreSQL 内省超时（${METADATA_TIMEOUT_MS}ms）`, { code: 'PG_TIMEOUT', status: 504 });
      throw new DbError(err.message, { code: 'PG_METADATA_ERROR' });
    }
  }

  async run(sql: string, opts: RunOptions = {}): Promise<QueryResult> {
    return this.runParams(sql, [], opts);
  }

  async runParams(sql: string, params: unknown[], opts: RunOptions = {}): Promise<QueryResult> {
    const started = Date.now();
    // 这里签出独占 client 才能 SET/RESET；排队/建连超时在 acquireClient 里包装成 POOL_TIMEOUT。
    const client = await this.acquireClient(opts.database);
    return this.runOnClient(client, sql, params, opts, started, false);
  }

  /**
   * 签出池内 client。pg-pool 对排队超时与建连超时都裸抛 Error，包装成 POOL_TIMEOUT，
   * 与 mysql.ts 的池排队超时同码同语义——长传输占满池子时用户能看到可操作的下一步。
   */
  private async acquireClient(database?: string): Promise<PoolClient> {
    try {
      return await this.pool(database).connect();
    } catch (err: any) {
      const msg = String(err?.message ?? '');
      if (/timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(msg)) {
        throw new DbError(`PostgreSQL 连接池获取连接超时（${POOL_CONNECTION_TIMEOUT_MS}ms）`, {
          code: 'POOL_TIMEOUT',
          status: 504,
          hint: `同连接并发任务过多或建连缓慢，等待 ${Math.round(POOL_CONNECTION_TIMEOUT_MS / 1000)} 秒未获得连接；数据传输进行中请错峰执行其它查询。`,
        });
      }
      throw err;
    }
  }

  /**
   * 真超时 + 行数下推的统一执行路径。
   * 服务端：SET statement_timeout 让 PG 自己取消慢查询（57014）；
   * 客户端看门狗兜底（服务端无响应/网络黑洞时 SET 也救不了），到期销毁 client，
   * 服务端查询随连接终止。事务内用 SET LOCAL（事务结束自动还原，aborted 时也不残留
   * 会话设置）；事务内超时同样销毁连接并把会话标记为 TX_ABORTED（P2-8）——PG 语句
   * 超时本就把事务置为 aborted，不可能继续提交，销毁即回滚，后续 run/commit 会明确
   * 报错并指向 ROLLBACK。
   */
  private async runOnClient(
    client: import('pg').PoolClient,
    sql: string,
    params: unknown[],
    opts: RunOptions,
    started: number,
    inTx: boolean,
    txSessionId?: string,
  ): Promise<QueryResult> {
    const ms = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_QUERY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let destroyed = false;
    const watchdog = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // 事务内也要销毁：超时的事务已不可继续（PG 侧是 aborted，客户端看门狗则是
        // 语句仍挂在连接上）。不销毁会把一个结果无人接收、后续语句无限排队的连接
        // 留给事务；销毁由 release(true) 从池中摘除，服务端事务随连接断开回滚。
        destroyed = true;
        client.release(true);
        reject(new DbError(`PostgreSQL 查询超时（${ms}ms）`, { code: 'PG_TIMEOUT', status: 504 }));
      }, ms);
    });
    try {
      await Promise.race([client.query(inTx ? `SET LOCAL statement_timeout = ${ms}` : `SET statement_timeout = ${ms}`), watchdog]);
      const maxRows = opts.maxRows && opts.maxRows > 0 ? opts.maxRows : 0;
      let pushed = maxRows > 0 ? wrapSelectLimit(sql, maxRows + 1, 'postgresql') : undefined;
      const markDestroyed = () => {
        destroyed = true;
      };
      let res: QueryResult;
      try {
        res = await Promise.race([this.streamCollect(client, pushed ?? sql, params, opts, started, inTx, markDestroyed), watchdog]);
      } catch (err: any) {
        // 外包一层子查询并非永远合法：重复列名（42701）、尾注释/特殊语法（42601）、
        // 列引用进不了子查询（42703）、不支持的特性（0A000）都回落原句，行数上限靠客户端裁剪。
        // 超时/取消不回落——原句只会跑得更久。
        if (pushed && ['42601', '42701', '42703', '0A000'].includes(err?.code)) {
          pushed = undefined;
          res = await Promise.race([this.streamCollect(client, sql, params, opts, started, inTx, markDestroyed), watchdog]);
        } else {
          throw err;
        }
      }
      // statement 始终回用户原句：下推包装句只用于执行，不能漏进图表 spec / 历史展示。
      res.statement = sql;
      return res;
    } catch (err: any) {
      // 57014 = statement_timeout 服务端取消，沿用超时语义而不是普通执行错误。
      // 流式路径已把原始错误包成 DbError（保留 SQLSTATE），必须先于 instanceof 判定。
      if (err?.code === '57014') {
        if (inTx) this.markTxAborted(txSessionId, destroyed);
        throw new DbError(`PostgreSQL 查询超时（${ms}ms）`, { code: 'PG_TIMEOUT', status: 504 });
      }
      if (err instanceof DbError) {
        if (inTx && err.code === 'PG_TIMEOUT') this.markTxAborted(txSessionId, destroyed);
        throw err;
      }
      throw new DbError(err?.message ?? 'PostgreSQL 执行失败', { code: err?.code ?? 'PG_ERROR' });
    } finally {
      if (timer) clearTimeout(timer);
      if (!inTx && !destroyed) {
        try {
          await client.query('RESET statement_timeout');
          client.release();
        } catch {
          // RESET 失败说明 client 状态不可信（连接已断/事务异常），销毁不回池，
          // 避免把改过的 statement_timeout 泄漏给下一个使用者。
          client.release(true);
        }
      }
    }
  }

  /**
   * 流式收集查询结果：逐行保留、行数 + 字节双上限，超限即停（对齐 mysql.ts streamCollect）。
   * 非事务超限销毁 client（服务端查询随连接终止）；事务内不能销毁，剩余行只排空不保留。
   */
  private streamCollect(
    client: import('pg').PoolClient,
    sql: string,
    params: unknown[],
    opts: RunOptions,
    started: number,
    inTx: boolean,
    markDestroyed: () => void,
  ): Promise<QueryResult> {
    return new Promise<QueryResult>((resolve, reject) => {
      const maxRows = opts.maxRows && opts.maxRows > 0 ? opts.maxRows : Number.POSITIVE_INFINITY;
      const columns: Array<{ name: string; type: string }> = [];
      const rows: unknown[][] = [];
      let bytes = 0;
      let truncated = false;
      let settled = false;
      let affected: number | undefined;

      const pushFields = (fields: PgField[]) => {
        for (const f of fields) columns.push({ name: f.name, type: OIDS[f.dataTypeID] ?? String(f.dataTypeID) });
      };
      const finish = (result?: { fields: PgField[]; rowCount: number | null }) => {
        if (settled) return;
        settled = true;
        if (!columns.length && result?.fields?.length) pushFields(result.fields);
        if (result?.rowCount != null) affected = result.rowCount;
        if (truncated && !inTx) {
          markDestroyed();
          client.release(true);
        }
        resolve({
          columns,
          rows,
          rowCount: rows.length,
          affected,
          durationMs: Date.now() - started,
          truncated,
          statement: sql,
        });
      };
      const stop = () => {
        truncated = true;
        // 事务里不能销毁 client：保持 'row' 监听排空剩余报文，'end' 时再结算。
        if (!inTx) finish();
      };

      const query = new PgQuery({ text: sql, values: params });
      query.on('row', (row, result) => {
        if (settled || truncated) return;
        if (!columns.length && result?.fields?.length) pushFields(result.fields);
        let size = 16;
        for (const key in row) size += estimateValueBytes(row[key]) + key.length;
        // 首行即使单独超预算也保留，否则用户什么都看不到；此后严格执行字节预算。
        if (rows.length >= maxRows || (rows.length > 0 && bytes + size > MAX_RESULT_BYTES)) {
          stop();
          return;
        }
        rows.push(columns.map((c) => row[c.name]));
        bytes += size;
        if (rows.length >= maxRows || bytes >= MAX_RESULT_BYTES) stop();
      });
      query.on('error', (err: any) => {
        if (settled) return;
        settled = true;
        reject(new DbError(err?.message ?? 'PostgreSQL 执行失败', { code: err?.code ?? 'PG_ERROR' }));
      });
      query.on('end', (result) => finish(result));
      try {
        (client.query as (q: PgStreamQuery) => unknown)(query);
      } catch (err: any) {
        if (!settled) {
          settled = true;
          reject(new DbError(err?.message ?? 'PostgreSQL 执行失败', { code: err?.code ?? 'PG_ERROR' }));
        }
      }
    });
  }

  /**
   * 全保真逐批读取（备份/迁移）：与 mysql.ts iterateRows 同语义——不截断、不整表进堆，
   * 消费方拉一批才继续。与 run/streamCollect 路径的差异：
   * - SET statement_timeout = 0：池默认 30s 的服务端总时长上限会掐断合法的大表全量读，
   *   改用「逐行空闲」看门狗——服务端停止吐行才判超时，销毁连接终止查询。
   * - 事件→生成器桥接：满批进有界队列，队列积压达到上限就暂停 socket，消费方取走一批
   *   才放行；峰值内存 ≈ (ROW_QUEUE_BATCHES + 1) 个批。
   * - 每条路径恰好 release 一次（pg-pool 双 release 会 throw）：正常读完 RESET 后回池；
   *   其余（取消/超时/maxRows 截断/出错/消费方提前退出）销毁，服务端查询随连接终止。
   * iterateRows 不参与跨请求事务（不碰 txClients），释放无需考虑事务态。
   * 空表也 yield 一个带 columns 的空批，调用方据此拿列信息；达到 maxRows 即隐式截断
   * （RowBatch 不表达截断，调用方按累计行数自行判断）。
   */
  async *iterateRows(sql: string, params: unknown[] = [], opts: RunOptions = {}): AsyncGenerator<RowBatch> {
    if (opts.signal?.aborted) throw new DbError('工具执行已取消', { code: 'ABORTED' });
    const client = await this.acquireClient(opts.database);
    if (opts.signal?.aborted) {
      client.release(true);
      throw new DbError('工具执行已取消', { code: 'ABORTED' });
    }
    let released = false;
    const destroy = () => {
      if (released) return;
      released = true;
      client.release(true);
    };
    try {
      // 关掉服务端总时长上限必须成功——否则首版行为仍被池默认 30s 掐断；失败即销毁返回。
      await client.query('SET statement_timeout = 0');
    } catch (err: any) {
      destroy();
      throw err instanceof DbError ? err : new DbError(err?.message ?? 'PostgreSQL 执行失败', { code: err?.code ?? 'PG_ERROR' });
    }
    const idleMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_QUERY_TIMEOUT_MS;
    const maxRows = opts.maxRows && opts.maxRows > 0 ? opts.maxRows : Number.POSITIVE_INFINITY;

    type QueueItem = { batch?: RowBatch; err?: DbError; done?: boolean };
    const pending: QueueItem[] = [];
    let wake: ((item: QueueItem) => void) | null = null;
    // 单消费者：有等待者时批直接投递（天然背压，不占队列），没有才排队。
    const pushItem = (item: QueueItem) => {
      if (!wake) {
        pending.push(item);
        return;
      }
      const w = wake;
      wake = null;
      w(item);
    };
    const nextItem = (): Promise<QueueItem> =>
      pending.length ? Promise.resolve(pending.shift() as QueueItem) : new Promise<QueueItem>((r) => { wake = r; });

    const columns: Array<{ name: string; type: string }> = [];
    const pushFields = (fields: PgField[]) => {
      for (const f of fields) columns.push({ name: f.name, type: OIDS[f.dataTypeID] ?? String(f.dataTypeID) });
    };
    let batch: unknown[][] = [];
    let batchBytes = 0;
    let rowCount = 0;
    let settled = false; // 终态（done 或 err）已入队，生产侧关闭
    let drained = false; // 服务端正常发完，finally 才可安全回池
    let paused = false;
    const socket = (client.connection as unknown as { stream?: { pause?: () => void; resume?: () => void } } | undefined)?.stream;
    const pauseSocket = () => {
      if (paused) return;
      paused = true;
      socket?.pause?.();
    };
    const flushBatch = () => {
      if (!batch.length) return;
      pushItem({ batch: { columns, rows: batch } });
      batch = [];
      batchBytes = 0;
      if (pending.length >= ROW_QUEUE_BATCHES) pauseSocket();
    };
    const finishDone = () => {
      if (settled) return;
      settled = true;
      flushBatch();
      pushItem({ done: true });
    };
    const fail = (err: DbError) => {
      if (settled) return;
      settled = true;
      // 超时/取消立刻销毁：服务端查询随连接终止；未交付的批一并丢弃——连接已不可信。
      destroy();
      pending.length = 0;
      pushItem({ err });
    };

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        fail(new DbError(`PostgreSQL 流式读取超时（${idleMs}ms 无数据返回）`, { code: 'PG_TIMEOUT', status: 504 }));
      }, idleMs);
    };
    const onAbort = () => fail(new DbError('工具执行已取消', { code: 'ABORTED' }));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    armIdle();

    const query = new PgQuery({ text: sql, values: params });
    query.on('row', (row, result) => {
      if (settled) return;
      armIdle();
      if (!columns.length && result?.fields?.length) pushFields(result.fields);
      const arrayRow = columns.map((c) => row[c.name]);
      batch.push(arrayRow);
      batchBytes += estimateRowBytes(arrayRow);
      rowCount += 1;
      if (batch.length >= ROW_BATCH_ROWS || batchBytes >= ROW_BATCH_BYTES) flushBatch();
      if (rowCount >= maxRows) {
        // 隐式截断即停：暂停 socket 防剩余行白读，残批照常交付；连接最终随 finally 销毁。
        pauseSocket();
        finishDone();
      }
    });
    query.on('error', (err: any) => {
      // 57014 = 服务端取消（管理员 pg_cancel_backend、idle_in_transaction_session_timeout 等），
      // 沿用 runOnClient 的超时语义而不是普通执行错误。
      if (err?.code === '57014') {
        fail(new DbError('PostgreSQL 查询超时（服务端取消）', { code: 'PG_TIMEOUT', status: 504 }));
        return;
      }
      fail(new DbError(err?.message ?? 'PostgreSQL 流式读取失败', { code: err?.code ?? 'PG_ERROR' }));
    });
    query.on('end', (result) => {
      if (settled) return;
      drained = true;
      if (!columns.length && result?.fields?.length) pushFields(result.fields);
      finishDone();
    });

    let yielded = false;
    try {
      try {
        (client.query as (q: PgStreamQuery) => unknown)(query);
      } catch (err: any) {
        throw new DbError(err?.message ?? 'PostgreSQL 执行失败', { code: err?.code ?? 'PG_ERROR' });
      }
      for (;;) {
        const item = await nextItem();
        if (item.err) throw item.err;
        if (item.done) break;
        yielded = true;
        yield item.batch as RowBatch;
        // 终态（maxRows 截断等）的暂停不复通：后面没有行需要再消费。
        if (paused && !settled) {
          paused = false;
          socket?.resume?.();
        }
      }
      if (opts.signal?.aborted) throw new DbError('工具执行已取消', { code: 'ABORTED' });
      if (!yielded) yield { columns, rows: [] };
    } catch (err: any) {
      throw err instanceof DbError ? err : new DbError(err?.message ?? 'PostgreSQL 流式读取失败', { code: err?.code ?? 'PG_ERROR' });
    } finally {
      // 先关闭生产侧：消费方提前 return 时 socket 上可能还压着几行报文，
      // 不让它们继续进队（连接马上销毁，批已无人认领）。
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (drained && !released) {
        try {
          await client.query('RESET statement_timeout');
          released = true;
          client.release();
        } catch {
          // RESET 失败说明 client 状态不可信，销毁不回池，避免把 statement_timeout=0
          // 泄漏给下一个使用者（与 runOnClient 同理）。
          destroy();
        }
      } else {
        destroy();
      }
    }
  }
  /** 开启跨请求事务：从连接池签出一条 client 固定住，后续语句都走它。 */
  async beginTransaction(sessionId: string, database?: string): Promise<void> {
    if (this.txClients.has(sessionId)) throw new DbError('该会话已有进行中的事务', { code: 'TX_ACTIVE' });
    const client = await this.pool(database).connect();
    try {
      await client.query('BEGIN');
    } catch (err: any) {
      // BEGIN 失败时连接状态未知，销毁不回池（与 finishTransaction 失败路径同理）。
      client.release(true);
      throw new DbError(err?.message ?? '开启事务失败', { code: 'TX_BEGIN' });
    }
    this.txClients.set(sessionId, client);
    this.txPoisoned.delete(sessionId);
  }

  async runInTransaction(sessionId: string, sql: string, params: unknown[], opts: RunOptions = {}): Promise<QueryResult> {
    const client = this.txClients.get(sessionId);
    if (!client) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    this.assertTxUsable(sessionId);
    const started = Date.now();
    return this.runOnClient(client, sql, params, opts, started, true, sessionId);
  }

  async commitTransaction(sessionId: string): Promise<void> {
    await this.finishTransaction(sessionId, 'COMMIT');
  }

  async rollbackTransaction(sessionId: string): Promise<void> {
    await this.finishTransaction(sessionId, 'ROLLBACK');
  }

  private async finishTransaction(sessionId: string, command: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    const client = this.txClients.get(sessionId);
    if (!client) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    // 中毒会话禁止提交：PG 对 aborted 事务的 COMMIT 会静默退化成 ROLLBACK（返回 ROLLBACK
    // 标签），若放行用户会以为提交成功。报 TX_ABORTED 并保留会话，等显式 ROLLBACK 清理。
    if (command === 'COMMIT') this.assertTxUsable(sessionId);
    const poison = this.txPoisoned.get(sessionId);
    this.txClients.delete(sessionId);
    this.txPoisoned.delete(sessionId);
    if (command === 'ROLLBACK' && poison?.connectionGone) return;
    let ok = false;
    try {
      await client.query(command);
      ok = true;
    } catch (err: any) {
      throw new DbError(err?.message ?? `${command === 'COMMIT' ? '提交' : '回滚'}事务失败`, {
        code: command === 'COMMIT' ? 'TX_COMMIT' : 'TX_ROLLBACK',
      });
    } finally {
      // P2-7：COMMIT/ROLLBACK 失败说明连接/事务状态不可信（PG 事务可能仍停在 aborted，
      // 连接可能已断）。pg-pool 的 release(true) 会走 _remove → client.end() 把该 client
      // 从池中摘除，绝不回池；只有命令成功且会话未中毒才普通 release() 归还。
      // 中毒会话即使 ROLLBACK 成功也销毁（与 mysql.ts 一致）：超时事件后连接不再复用，
      // 避免在途取消报文/残留状态影响下一个借用者。
      if (ok && !poison) client.release();
      else client.release(true);
    }
  }

  /** 备份恢复用：PG 的 simple query 一次往返执行整段脚本，脚本内任一语句失败整段回滚。 */
  async execScript(sql: string, database?: string, opts: RunOptions = {}): Promise<void> {
    throwIfAborted(opts.signal);
    let client: PoolClient | undefined;
    const onAbort = () => client?.connection?.stream?.destroy();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let ok = false;
    try {
      client = await this.pool(database).connect();
      throwIfAborted(opts.signal);
      // 池默认 statement_timeout 是内省用的 30s，恢复脚本的大语句必须放宽，否则中途被 57014 掐断。
      await client.query(`SET statement_timeout = ${SCRIPT_TIMEOUT_MS}`);
      await client.query(sql);
      throwIfAborted(opts.signal);
      ok = true;
    } catch (err: any) {
      if (opts.signal?.aborted) {
        ok = false;
        throw new DbError('工具执行已取消', { code: 'ABORTED' });
      }
      throw new DbError(err?.message ?? 'PostgreSQL 脚本执行失败', { code: err?.code ?? 'PG_SCRIPT_ERROR' });
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      if (ok && client) {
        try {
          await client.query('RESET statement_timeout');
          client.release();
        } catch {
          client.release(true);
        }
      } else {
        // 脚本失败后 client 可能停在 aborted 事务/断连状态，RESET 不可靠，直接销毁。
        client?.release(true);
      }
    }
  }

  /** 连接被回收前先回滚，避免事务悬挂占着连接。 */
  async close(): Promise<void> {
    for (const [sessionId] of this.txClients) {
      await this.finishTransaction(sessionId, 'ROLLBACK').catch(() => undefined);
    }
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => undefined)));
    this.pools.clear();
  }

  /**
   * 事务内超时 → 会话中毒（P2-8）。不删 txClients：墓碑要留给 ROLLBACK 清理，
   * 否则 manager 的 txSessions 还在、commit/rollback 会变成 TX_NOT_FOUND 连环错。
   */
  private markTxAborted(sessionId: string | undefined, connectionGone: boolean): void {
    if (!sessionId || !this.txClients.has(sessionId)) return;
    const prev = this.txPoisoned.get(sessionId);
    this.txPoisoned.set(sessionId, { connectionGone: (prev?.connectionGone ?? false) || connectionGone });
  }

  /** 中毒会话的后续执行/提交一律拒绝，并明确指向唯一出口 ROLLBACK。 */
  private assertTxUsable(sessionId: string): void {
    if (!this.txPoisoned.has(sessionId)) return;
    throw new DbError('PostgreSQL 事务已因超时中止，不能继续执行或提交', {
      code: 'TX_ABORTED',
      hint: '该事务已被超时取消（事务状态 aborted）；请执行 ROLLBACK 结束事务后再重新开启。',
    });
  }
}
