import dmdb from 'dmdb';
import type { ColumnInfo, Engine, IndexInfo, QueryResult, TableInfo } from '@aidb/core';
import type { Driver, DriverTestResult, RunOptions } from './types';
import { authorityHost } from './host';
import { DbError } from './types';
import { throwIfAborted, withQueryTimeout } from './timeout';

export interface DmOptions {
  host: string;
  port: number;
  user?: string;
  password?: string;
  database?: string;
  /**
   * 达梦登录加密逃生门（docs/37 WP-B）。对应 dmdb 连接串属性 loginEncrypt——
   * 上游契约见 dmdb@1.0.52452 index.d.ts L626-629「通信是否加密 @default true」
   * （https://cdn.jsdelivr.net/npm/dmdb@1.0.52452/index.d.ts）。
   * 缺省（undefined）与 true 都不下发任何属性，即保持上游缺省的加密登录；
   * 仅显式 false 才追加 loginEncrypt=false，用于要求非默认加密配置的实例。
   */
  dmLoginEncrypt?: boolean;
}

function metaList(metaData: unknown): dmdb.Metadata[] {
  if (!Array.isArray(metaData) || !metaData.length) return [];
  return (Array.isArray(metaData[0]) ? metaData[0] : metaData) as dmdb.Metadata[];
}

function rowsOf(result: { rows?: unknown[] }): Array<Record<string, unknown>> {
  return (result.rows ?? []) as Array<Record<string, unknown>>;
}

function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `<binary ${value.length} bytes>`;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') {
    const lob = value as { getData?: () => Promise<unknown> };
    if (typeof lob.getData === 'function') return '<lob>';
    return value;
  }
  return value;
}

/** 导出仅为单测钉住分支优先级与正则口径（dm.test.ts）；生产调用方都在本文件内。 */
export function dmHint(err: any): string | undefined {
  const message = String(err?.message ?? '');
  if (/digital envelope routines|ERR_OSSL_EVP_UNSUPPORTED/i.test(message)) {
    return '达梦驱动使用 DES-CFB 登录加密，需要 Node 启动参数 --openssl-legacy-provider；桌面端 Bridge 已内置，独立部署请添加该参数';
  }
  // 加密握手类失败（docs/37 WP-B）：提示显式逃生门，但不自动降级重试——
  // 静默退回明文登录会把「连上了」掩盖成安全降级，必须由用户在连接设置里确认。
  // 只匹配 dmdb 的加密类错误文案（error.js 6071/6072/6069 的中英串）与 loginEncrypt 属性名，
  // 不用裸 encrypt：dmHint 也被查询/事务路径复用，TDE 报错或 SQL 文本里的 encrypt 不该指向本开关。
  if (/消息加密失败|消息解密失败|不支持的加密类型|Fail to (?:encrypt|decrypt) message|Invalid cipher type|通讯加密|通信加密|loginEncrypt/i.test(message)) {
    return '实例可能要求非默认的通信加密配置；可在连接设置中关闭「登录加密（DM）」后重试（注意：关闭该开关会降低口令传输保护）';
  }
  return undefined;
}

export class DmDriver implements Driver {
  engine: Engine = 'dm';
  private poolClient?: dmdb.Pool;
  private connecting?: Promise<dmdb.Pool>;
  /** 跨请求事务：会话 id → 被固定的池内连接。 */
  private txConnections = new Map<string, dmdb.Connection>();

  constructor(private opts: DmOptions) {}

  private async pool(): Promise<dmdb.Pool> {
    if (this.poolClient) return this.poolClient;
    if (!this.connecting) {
      const user = encodeURIComponent(this.opts.user ?? 'SYSDBA');
      const password = encodeURIComponent(this.opts.password ?? '');
      // 达梦登录加密逃生门（docs/37 WP-B）：仅显式 false 才下发 loginEncrypt=false；
      // true/缺省不下发任何属性，保持 dmdb 上游缺省（加密登录），现行为不变。
      const encryptParam = this.opts.dmLoginEncrypt === false ? '?loginEncrypt=false' : '';
      const connectString = `dm://${user}:${password}@${authorityHost(this.opts.host || '127.0.0.1')}:${this.opts.port || 5236}${encryptParam}`;
      this.connecting = dmdb
        .createPool({
          connectString,
          poolMax: 3,
          poolMin: 0,
          poolTimeout: 60,
          testOnBorrow: true,
          validationQuery: 'SELECT 1 FROM DUAL',
        })
        .then((pool) => {
          this.poolClient = pool;
          return pool;
        })
        .catch((err) => {
          this.connecting = undefined;
          throw err;
        });
    }
    return this.connecting;
  }

  private async withConnection<T>(fn: (connection: dmdb.Connection) => Promise<T>): Promise<T> {
    const pool = await this.pool();
    const connection = await pool.getConnection();
    try {
      return await fn(connection);
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  private async execute(sql: string, params: unknown[], opts: RunOptions = {}): Promise<{ result: dmdb.Result<Record<string, unknown>>; columns: { name: string; type?: string }[] }> {
    return this.withConnection(async (connection) => {
      const result = (await withQueryTimeout(
        connection.execute(sql, params, {
          autoCommit: true,
          maxRows: opts.maxRows,
          outFormat: dmdb.OUT_FORMAT_OBJECT,
        }) as Promise<dmdb.Result<Record<string, unknown>>>,
        opts.timeoutMs,
        {
          code: 'DM_TIMEOUT',
          label: '达梦查询',
          // 诚实语义（docs/38 T3）：dmdb 无公开 destroy()，池连接 close() = 隐式提交/回滚后
          // 归还池、不销毁 socket；且 dmdb 按 socket 串行请求队列，close 的往返排在超时
          // 语句之后——该池槽位（poolMax 3）会被占用到语句自然跑完，在途语句不被服务端
          // 取消（dmdb 无取消 API），这是残留风险。onTimeout 的价值：客户端立即不再等待、
          // 半死连接语句结束后不再被复用（归还前经 commit/rollback 收尾）。
          onTimeout: () => void connection.close().catch(() => undefined),
        },
      )) as dmdb.Result<Record<string, unknown>>;
      const columns = metaList(result.metaData).map((meta) => ({ name: meta.name, type: meta.dbTypeName }));
      return { result, columns };
    });
  }

  async test(): Promise<DriverTestResult> {
    const started = Date.now();
    try {
      await this.withConnection(async (connection) => {
        await connection.ping();
        await connection.execute('SELECT 1 AS ok FROM DUAL');
      });
      return { ok: true, version: '达梦 DM8', latencyMs: Date.now() - started };
    } catch (err: any) {
      const hint = dmHint(err);
      return { ok: false, latencyMs: Date.now() - started, message: `${err?.message ?? '连接失败'}${hint ? `（${hint}）` : ''}` };
    }
  }

  async listDatabases(): Promise<string[]> {
    try {
      const { result } = await this.execute('SELECT DISTINCT OWNER AS NAME FROM ALL_TABLES ORDER BY OWNER', [], { maxRows: 500 });
      const names = (result.rows ?? []).map((row) => String(row.NAME ?? row.name ?? '').trim()).filter(Boolean);
      if (names.length) return names;
    } catch {
      /* fall through to current user */
    }
    const { result } = await this.execute('SELECT USER AS NAME FROM DUAL', [], { maxRows: 1 });
    return [String(result.rows?.[0]?.NAME ?? result.rows?.[0]?.name ?? 'SYSDBA')];
  }

  async describe(database?: string): Promise<TableInfo[]> {
    const schema = (database || this.opts.database || (await this.currentUser())).toUpperCase();
    try {
      return await this.withConnection((connection) => this.describeOnConnection(
        connection,
        schema,
        (sql, params, options = {}) => connection.execute(sql, params, options),
      ));
    } catch (err: any) {
      throw new DbError(err?.message ?? `无法读取达梦 schema ${schema}`, { code: err?.errCode ? `DM_${err.errCode}` : 'DM_ERROR', hint: dmHint(err) });
    }
  }

  /** 备份快照专用：schema 解析和全部 catalog 都固定在该事务连接上。 */
  async describeInTransaction(sessionId: string, database?: string, opts: RunOptions = {}): Promise<TableInfo[]> {
    const connection = this.txConnections.get(sessionId);
    if (!connection) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    throwIfAborted(opts.signal);
    let schema = database || this.opts.database;
    if (!schema) {
      const current = await this.runInTransaction(sessionId, 'SELECT USER AS NAME FROM DUAL', [], opts);
      schema = String(current.rows[0]?.[0] ?? 'SYSDBA');
    }
    const execute = async (sql: string, params: unknown[], options: Record<string, unknown> = {}) => {
      throwIfAborted(opts.signal);
      const result = await withQueryTimeout(
        connection.execute(sql, params, { ...options, autoCommit: false }) as Promise<dmdb.Result<Record<string, unknown>>>,
        opts.timeoutMs,
        {
          code: 'DM_TIMEOUT',
          label: '达梦查询',
          // 事务连接超时：先删驱动内会话映射（防死连接被当成可继续的会话），再 close()。
          // dmdb 的 close 对未提交事务按服务端兼容模式 commit 或 rollback 后归还池——
          // 被放弃事务的结局取决于服务端 COMPATIBLE_MODE，dmdb 无服务端取消 API，
          // close 的往返排在超时语句之后，池槽位释放前语句可能仍在跑（残留风险，
          // 见 execute() 同名注释）。保证的是：会话不再被复用、上层按 DM_TIMEOUT 清理。
          onTimeout: () => {
            this.txConnections.delete(sessionId);
            void connection.close().catch(() => undefined);
          },
        },
      );
      throwIfAborted(opts.signal);
      return result;
    };
    try {
      return await this.describeOnConnection(connection, schema.toUpperCase(), execute);
    } catch (err: any) {
      if (err instanceof DbError) throw err;
      throw new DbError(err?.message ?? `无法读取达梦 schema ${schema}`, { code: err?.errCode ? `DM_${err.errCode}` : 'DM_ERROR', hint: dmHint(err) });
    }
  }

  private async describeOnConnection(
    connection: dmdb.Connection,
    schema: string,
    execute: (sql: string, params: unknown[], options?: Record<string, unknown>) => Promise<dmdb.Result<Record<string, unknown>>>,
  ): Promise<TableInfo[]> {
    try {
      const tables = await execute(
          'SELECT TABLE_NAME AS NAME, NUM_ROWS AS ROW_EST FROM ALL_TABLES WHERE OWNER = ? ORDER BY TABLE_NAME',
          [schema],
          { outFormat: dmdb.OUT_FORMAT_OBJECT, maxRows: 5000 },
        );
        const views = await execute(
          'SELECT VIEW_NAME AS NAME FROM ALL_VIEWS WHERE OWNER = ? ORDER BY VIEW_NAME',
          [schema],
          { outFormat: dmdb.OUT_FORMAT_OBJECT, maxRows: 5000 },
        );
        const columns = await execute(
          `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, DATA_LENGTH, DATA_PRECISION, DATA_SCALE, NULLABLE, DATA_DEFAULT
           FROM ALL_TAB_COLUMNS WHERE OWNER = ? ORDER BY TABLE_NAME, COLUMN_ID`,
          [schema],
          { outFormat: dmdb.OUT_FORMAT_OBJECT, maxRows: 100000 },
        );
        const indexes = await execute(
          `SELECT i.TABLE_NAME, i.INDEX_NAME, i.UNIQUENESS, c.COLUMN_NAME, c.COLUMN_POSITION
           FROM ALL_INDEXES i
           JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME
           WHERE i.OWNER = ? ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION`,
          [schema],
          { outFormat: dmdb.OUT_FORMAT_OBJECT, maxRows: 100000 },
        );
        const primary = await execute(
          `SELECT cc.TABLE_NAME, cc.COLUMN_NAME
           FROM ALL_CONSTRAINTS c
           JOIN ALL_CONS_COLUMNS cc ON cc.OWNER = c.OWNER AND cc.CONSTRAINT_NAME = c.CONSTRAINT_NAME
           WHERE c.OWNER = ? AND c.CONSTRAINT_TYPE = 'P'`,
          [schema],
          { outFormat: dmdb.OUT_FORMAT_OBJECT, maxRows: 100000 },
        );

        const viewNames = new Set(rowsOf(views).map((row) => String(row.NAME ?? row.name)));
        const columnsByTable = new Map<string, ColumnInfo[]>();
        const pkByTable = new Map<string, Set<string>>();
        for (const row of rowsOf(primary)) {
          const table = String(row.TABLE_NAME ?? row.table_name ?? '');
          const column = String(row.COLUMN_NAME ?? row.column_name ?? '');
          if (!pkByTable.has(table)) pkByTable.set(table, new Set());
          pkByTable.get(table)!.add(column);
        }
        for (const row of rowsOf(columns)) {
          const table = String(row.TABLE_NAME ?? row.table_name ?? '');
          const name = String(row.COLUMN_NAME ?? row.column_name ?? '');
          const dataType = String(row.DATA_TYPE ?? row.data_type ?? '');
          const precision = Number(row.DATA_PRECISION ?? row.data_precision ?? 0);
          const scale = Number(row.DATA_SCALE ?? row.data_scale ?? 0);
          const type = /NUMBER|DECIMAL|NUMERIC/i.test(dataType) && precision
            ? `${dataType}(${precision}${scale ? `,${scale}` : ''})`
            : dataType;
          const list = columnsByTable.get(table) ?? [];
          list.push({
            name,
            type,
            nullable: String(row.NULLABLE ?? row.nullable ?? 'Y').toUpperCase() === 'Y',
            defaultValue:
              row.DATA_DEFAULT === undefined || row.DATA_DEFAULT === null || String(row.DATA_DEFAULT).toLowerCase() === 'null'
                ? null
                : String(row.DATA_DEFAULT),
            primaryKey: pkByTable.get(table)?.has(name) ?? false,
            autoIncrement: false,
          });
          columnsByTable.set(table, list);
        }
        const indexesByTable = new Map<string, IndexInfo[]>();
        for (const row of rowsOf(indexes)) {
          const table = String(row.TABLE_NAME ?? row.table_name ?? '');
          const name = String(row.INDEX_NAME ?? row.index_name ?? '');
          const list = indexesByTable.get(table) ?? [];
          let index = list.find((item) => item.name === name);
          if (!index) {
            index = { name, columns: [], unique: String(row.UNIQUENESS ?? row.uniqueness ?? '').toUpperCase() === 'UNIQUE', primary: false };
            list.push(index);
          }
          index.columns.push(String(row.COLUMN_NAME ?? row.column_name ?? ''));
          indexesByTable.set(table, list);
        }

        const tablesList: TableInfo[] = [];
        for (const row of rowsOf(tables)) {
          const name = String(row.NAME ?? row.name ?? '');
          tablesList.push({
            name,
            type: viewNames.has(name) ? 'view' : 'table',
            schema,
            rowEstimate: row.ROW_EST === undefined || row.ROW_EST === null ? undefined : Number(row.ROW_EST),
            columns: columnsByTable.get(name) ?? [],
            indexes: indexesByTable.get(name) ?? [],
          });
        }
        for (const name of viewNames) {
          if (!tablesList.some((table) => table.name === name)) {
            tablesList.push({ name, type: 'view', schema, columns: columnsByTable.get(name) ?? [] });
          }
        }
        return tablesList.sort((a, b) => a.name.localeCompare(b.name));
    } catch (err: any) {
      if (err instanceof DbError) throw err;
      throw new DbError(err?.message ?? `无法读取达梦 schema ${schema}`, { code: err?.errCode ? `DM_${err.errCode}` : 'DM_ERROR', hint: dmHint(err) });
    }
  }

  private async currentUser(): Promise<string> {
    const { result } = await this.execute('SELECT USER AS NAME FROM DUAL', [], { maxRows: 1 });
    return String(result.rows?.[0]?.NAME ?? result.rows?.[0]?.name ?? 'SYSDBA');
  }

  async run(sql: string, opts: RunOptions = {}): Promise<QueryResult> {
    return this.runParams(sql, [], opts);
  }

  async runParams(sql: string, params: unknown[], opts: RunOptions = {}): Promise<QueryResult> {
    const started = Date.now();
    try {
      const { result, columns } = await this.execute(sql, params, opts);
      const rows = (result.rows ?? []).map((row) => columns.map((column) => normalizeValue(row[column.name])));
      return {
        columns,
        rows,
        rowCount: rows.length,
        durationMs: Date.now() - started,
        affected: result.rowsAffected,
        statement: sql,
      };
    } catch (err: any) {
      throw new DbError(err?.message ?? '达梦执行失败', { code: err?.errCode ? `DM_${err.errCode}` : 'DM_ERROR', hint: dmHint(err) });
    }
  }

  /** 开启跨请求事务：固定一条池内连接，事务期间 autoCommit=false。 */
  async beginTransaction(sessionId: string, _database?: string): Promise<void> {
    if (this.txConnections.has(sessionId)) throw new DbError('该会话已有进行中的事务', { code: 'TX_ACTIVE' });
    const pool = await this.pool();
    const connection = await pool.getConnection();
    this.txConnections.set(sessionId, connection);
  }

  async runInTransaction(sessionId: string, sql: string, params: unknown[], opts: RunOptions = {}): Promise<QueryResult> {
    const connection = this.txConnections.get(sessionId);
    if (!connection) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    const started = Date.now();
    try {
      const result = (await withQueryTimeout(
        connection.execute(sql, params, {
          autoCommit: false,
          maxRows: opts.maxRows,
          outFormat: dmdb.OUT_FORMAT_OBJECT,
        }) as Promise<dmdb.Result<Record<string, unknown>>>,
        opts.timeoutMs,
        {
          code: 'DM_TIMEOUT',
          label: '达梦查询',
          // 同 describeInTransaction 的 execute 闭包：删映射 + close 收尾被放弃的事务；
          // 不能只 close 不删，否则死连接会残留成「可继续的事务会话」。
          onTimeout: () => {
            this.txConnections.delete(sessionId);
            void connection.close().catch(() => undefined);
          },
        },
      )) as dmdb.Result<Record<string, unknown>>;
      const columns = metaList(result.metaData).map((meta) => ({ name: meta.name, type: meta.dbTypeName }));
      const rows = (result.rows ?? []).map((row) => columns.map((column) => normalizeValue(row[column.name])));
      return {
        columns,
        rows,
        rowCount: rows.length,
        durationMs: Date.now() - started,
        affected: result.rowsAffected,
        statement: sql,
      };
    } catch (err: any) {
      // 超时错误必须原样透出 DM_TIMEOUT code——manager.query() 靠它识别「事务会话已死」
      // 并从 txSessions 移除；在这里再包一层 DM_ERROR 会把 code 弄丢，导致孤儿残留。
      if (err instanceof DbError && err.code === 'DM_TIMEOUT') throw err;
      throw new DbError(err?.message ?? '达梦事务执行失败', { code: err?.errCode ? `DM_${err.errCode}` : 'DM_ERROR', hint: dmHint(err) });
    }
  }

  async commitTransaction(sessionId: string): Promise<void> {
    await this.finishTransaction(sessionId, 'commit');
  }

  async rollbackTransaction(sessionId: string): Promise<void> {
    await this.finishTransaction(sessionId, 'rollback');
  }

  private async finishTransaction(sessionId: string, mode: 'commit' | 'rollback'): Promise<void> {
    const connection = this.txConnections.get(sessionId);
    if (!connection) throw new DbError('事务会话不存在或已结束', { code: 'TX_NOT_FOUND', status: 404 });
    this.txConnections.delete(sessionId);
    try {
      if (mode === 'commit') await connection.commit();
      else await connection.rollback();
    } catch (err: any) {
      throw new DbError(err?.message ?? `${mode === 'commit' ? '提交' : '回滚'}事务失败`, {
        code: mode === 'commit' ? 'TX_COMMIT' : 'TX_ROLLBACK',
      });
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    for (const sessionId of [...this.txConnections.keys()]) {
      await this.finishTransaction(sessionId, 'rollback').catch(() => undefined);
    }
    await this.poolClient?.close().catch(() => undefined);
    this.poolClient = undefined;
    this.connecting = undefined;
  }
}
