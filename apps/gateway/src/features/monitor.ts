import { statSync } from 'node:fs';
import { engineMeta, quoteLiteral, type QueryResult } from '@aidb/core';
import type { ConnectionManager } from '../manager';
import type { Store } from '../store';

export interface MonitorItem {
  label: string;
  value: string | number;
}

export interface MonitorSection {
  title: string;
  items: MonitorItem[];
  error?: string;
}

export interface MonitorSession {
  id: string;
  user?: string;
  database?: string;
  state?: string;
  query?: string;
  elapsed?: string;
}

export interface MonitorResult {
  engine: string;
  version?: string;
  sampledAt: string;
  sections: MonitorSection[];
  sessions: MonitorSession[];
  error?: string;
  /** 会话列表单独失败时只标记这里；指标分区照常返回。 */
  sessionsError?: string;
}

export interface MonitorConnectionOptions {
  /** 请求断连/取消信号，透传给 manager.query 与 schema 读取。 */
  signal?: AbortSignal;
  /** 路由 requestExecution 生成的执行追踪 id，取消时由 manager.cancelExecution 定位在途查询。 */
  executionId?: string;
  /** 单条查询超时；省略时走 manager 的默认查询超时。 */
  timeoutMs?: number;
}

function rowValue(result: QueryResult, column: string): unknown {
  const index = result.columns.findIndex((item) => item.name.toLowerCase() === column.toLowerCase());
  return index === -1 ? undefined : result.rows[0]?.[index];
}

function pairs(result: QueryResult): MonitorItem[] {
  return result.rows.map((row) => ({ label: String(row[0] ?? ''), value: row[1] as string | number }));
}

function fmtBytes(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

function emptyResult(): QueryResult {
  return { columns: [], rows: [], rowCount: 0, durationMs: 0 };
}

export async function monitorConnection(
  store: Store,
  manager: ConnectionManager,
  connectionId: string,
  opts: MonitorConnectionOptions = {},
): Promise<MonitorResult> {
  const conn = store.getConnection(connectionId);
  if (!conn) throw new Error('连接不存在');
  const family = engineMeta(conn.engine).dialect;
  const sampledAt = new Date().toISOString();
  const sections: MonitorSection[] = [];
  const sessions: MonitorSession[] = [];
  let version: string | undefined;
  let error: string | undefined;
  let sessionsError: string | undefined;
  const execution = { signal: opts.signal, executionId: opts.executionId, timeoutMs: opts.timeoutMs };
  // 与查询窗口走同一条执行咽喉：只读校验、多语句拒绝、超时、取消、审计都由 manager.query 统一把关。
  // 此前直调 driver.run 绕过了这些约束（审计 F-OPS-2）。
  const run = async (sql: string, maxRows = 200, database?: string): Promise<QueryResult> => {
    const batch = await manager.query(connectionId, sql, {
      database: database ?? conn.database,
      maxRows,
      allowMulti: false,
      autoLimit: false,
      actor: 'user',
      signal: opts.signal,
      executionId: opts.executionId,
      timeoutMs: opts.timeoutMs,
      skipHistory: true,
    });
    return batch.sets[0] ?? emptyResult();
  };
  // 每个分区各自兜错：某一类指标/某一条语句失败时，其它分区仍然返回，而不是整页空白。
  const add = async (title: string, fn: () => Promise<MonitorItem[]>) => {
    try {
      sections.push({ title, items: await fn() });
    } catch (err: any) {
      sections.push({ title, items: [], error: err?.message ?? '查询失败' });
    }
  };
  const readSessions = async (fn: () => Promise<MonitorSession[]>) => {
    try {
      sessions.push(...(await fn()));
    } catch (err: any) {
      sessionsError = err?.message ?? '会话列表读取失败';
    }
  };

  try {
    if (conn.engine === 'sqlite') {
      await add('数据库', async () => {
        const pageCount = await run('PRAGMA page_count');
        const pageSize = await run('PRAGMA page_size');
        const free = await run('PRAGMA freelist_count');
        const journal = await run('PRAGMA journal_mode');
        let fileSize = 0;
        try {
          fileSize = conn.database ? statSync(conn.database).size : 0;
        } catch {
          /* ignore */
        }
        version = `SQLite ${rowValue(await run('SELECT sqlite_version() AS v'), 'v') ?? ''}`;
        return [
          { label: '文件大小', value: fmtBytes(fileSize) },
          { label: '页数 × 页大小', value: `${Number(rowValue(pageCount, 'page_count') ?? 0).toLocaleString()} × ${Number(rowValue(pageSize, 'page_size') ?? 0).toLocaleString()}` },
          { label: '空闲页', value: Number(rowValue(free, 'freelist_count') ?? 0).toLocaleString() },
          { label: 'Journal 模式', value: String(rowValue(journal, 'journal_mode') ?? '—') },
        ];
      });
      await add('对象', async () => {
        const schema = await manager.schema(connectionId, undefined, true, 30000, execution);
        return [
          { label: '表', value: schema.flatMap((item) => item.tables).filter((table) => table.type === 'table').length },
          { label: '视图', value: schema.flatMap((item) => item.tables).filter((table) => table.type === 'view').length },
          { label: '估算行数', value: schema.flatMap((item) => item.tables).reduce((sum, table) => sum + (table.rowEstimate ?? 0), 0).toLocaleString() },
        ];
      });
    } else if (family === 'mysql') {
      let status: QueryResult | undefined;
      let statusError: unknown;
      try {
        status = await run('SHOW GLOBAL STATUS', 2000);
      } catch (err) {
        statusError = err;
      }
      const statusMap = new Map((status?.rows ?? []).map((row) => [String(row[0]).toLowerCase(), row[1]]));
      await add('运行状态', async () => {
        if (statusError) throw statusError;
        version = String(rowValue(await run('SELECT VERSION() AS v'), 'v') ?? '');
        const variable = await run('SHOW VARIABLES LIKE "max_connections"');
        return [
          { label: 'Uptime', value: `${Math.floor(Number(statusMap.get('uptime') ?? 0) / 3600)} h` },
          { label: '当前连接', value: Number(statusMap.get('threads_connected') ?? 0).toLocaleString() },
          { label: '累计查询', value: Number(statusMap.get('queries') ?? 0).toLocaleString() },
          { label: '慢查询', value: Number(statusMap.get('slow_queries') ?? 0).toLocaleString() },
          { label: 'InnoDB Buffer Pool 命中', value: `${Number(statusMap.get('innodb_buffer_pool_read_requests') ?? 0).toLocaleString()} req` },
          { label: '最大连接数', value: String(variable.rows[0]?.[1] ?? '—') },
        ];
      });
      await add('网络', async () => {
        if (statusError) throw statusError;
        const bytesIn = Number(statusMap.get('bytes_received') ?? 0);
        const bytesOut = Number(statusMap.get('bytes_sent') ?? 0);
        return [{ label: '接收', value: fmtBytes(bytesIn) }, { label: '发送', value: fmtBytes(bytesOut) }];
      });
      await readSessions(async () => {
        const list = await run('SHOW FULL PROCESSLIST', 100);
        const out: MonitorSession[] = [];
        for (const row of list.rows) {
          out.push({
            id: String(row[0]),
            user: String(row[1] ?? ''),
            database: String(row[3] ?? ''),
            state: String(row[4] ?? ''),
            query: String(row[7] ?? ''),
            elapsed: String(row[5] ?? ''),
          });
        }
        return out;
      });
    } else if (family === 'postgres') {
      await add('数据库', async () => {
        version = String(rowValue(await run('SELECT version() AS v'), 'v') ?? '').split(' ').slice(0, 3).join(' ');
        const dbStat = await run(
          'SELECT numbackends, xact_commit, xact_rollback, blks_read, blks_hit, deadlocks, pg_size_pretty(pg_database_size(current_database())) AS size FROM pg_stat_database WHERE datname = current_database()',
        );
        const hit = Number(rowValue(dbStat, 'blks_hit') ?? 0);
        const read = Number(rowValue(dbStat, 'blks_read') ?? 0);
        const ratio = hit + read > 0 ? ((hit / (hit + read)) * 100).toFixed(2) : '—';
        return [
          { label: '大小', value: String(rowValue(dbStat, 'size') ?? '—') },
          { label: '后端连接', value: Number(rowValue(dbStat, 'numbackends') ?? 0) },
          { label: '事务提交', value: Number(rowValue(dbStat, 'xact_commit') ?? 0).toLocaleString() },
          { label: '事务回滚', value: Number(rowValue(dbStat, 'xact_rollback') ?? 0).toLocaleString() },
          { label: '缓存命中率', value: `${ratio}%` },
          { label: '死锁', value: Number(rowValue(dbStat, 'deadlocks') ?? 0) },
        ];
      });
      await readSessions(async () => {
        const act = await run(
          "SELECT pid, usename, datname, state, query, EXTRACT(EPOCH FROM (now() - query_start))::int AS elapsed FROM pg_stat_activity WHERE pid <> pg_backend_pid() ORDER BY query_start",
          100,
        );
        const names = act.columns.map((column) => column.name);
        const out: MonitorSession[] = [];
        for (const row of act.rows) {
          const get = (name: string) => row[names.indexOf(name)];
          out.push({ id: String(get('pid')), user: String(get('usename') ?? ''), database: String(get('datname') ?? ''), state: String(get('state') ?? ''), query: String(get('query') ?? ''), elapsed: `${get('elapsed') ?? 0}s` });
        }
        return out;
      });
    } else if (family === 'mssql') {
      await add('服务器', async () => {
        version = String(rowValue(await run('SELECT @@VERSION AS v'), 'v') ?? '').split('\n')[0];
        const sys = await run('SELECT cpu_count, physical_memory_kb, (SELECT COUNT(*) FROM sys.dm_exec_sessions) AS sessions FROM sys.dm_os_sys_info');
        return [
          { label: 'CPU', value: Number(rowValue(sys, 'cpu_count') ?? 0) },
          { label: '内存', value: fmtBytes(Number(rowValue(sys, 'physical_memory_kb') ?? 0) * 1024) },
          { label: '会话数', value: Number(rowValue(sys, 'sessions') ?? 0) },
        ];
      });
      await readSessions(async () => {
        const list = await run('SELECT session_id, login_name, DB_NAME(database_id) AS db, status, program_name FROM sys.dm_exec_sessions WHERE is_user_process = 1', 100);
        const names = list.columns.map((column) => column.name);
        const out: MonitorSession[] = [];
        for (const row of list.rows) {
          const get = (name: string) => row[names.indexOf(name)];
          out.push({ id: String(get('session_id')), user: String(get('login_name') ?? ''), database: String(get('db') ?? ''), state: String(get('status') ?? ''), query: String(get('program_name') ?? '') });
        }
        return out;
      });
    } else if (family === 'oracle' || family === 'dm') {
      await add('实例', async () => {
        const inst = await run('SELECT instance_name, status, version, startup_time FROM v$instance');
        version = String(rowValue(inst, 'version') ?? '');
        return [
          { label: '实例', value: String(rowValue(inst, 'instance_name') ?? '') },
          { label: '状态', value: String(rowValue(inst, 'status') ?? '') },
          { label: '启动时间', value: String(rowValue(inst, 'startup_time') ?? '') },
        ];
      });
      await readSessions(async () => {
        const list = await run("SELECT sid, serial#, username, status, program FROM v$session WHERE type = 'USER'", 100);
        const names = list.columns.map((column) => column.name);
        const out: MonitorSession[] = [];
        for (const row of list.rows) {
          const get = (name: string) => row[names.indexOf(name)];
          out.push({ id: `${get('sid')},${get('serial#')}`, user: String(get('username') ?? ''), state: String(get('status') ?? ''), query: String(get('program') ?? '') });
        }
        return out;
      });
    } else if (family === 'clickhouse') {
      await add('运行状态', async () => {
        version = String(rowValue(await run('SELECT version() AS v'), 'v') ?? '');
        const metrics = await run(
          "SELECT metric, value FROM system.metrics WHERE metric IN ('Query','QueryThread','Merge','PartMutation','TCPConnection','HTTPConnection','MemoryTracking')",
        );
        return pairs(metrics);
      });
      await readSessions(async () => {
        const list = await run('SELECT query_id, user, elapsed, query FROM system.processes', 100);
        const names = list.columns.map((column) => column.name);
        const out: MonitorSession[] = [];
        for (const row of list.rows) {
          const get = (name: string) => row[names.indexOf(name)];
          out.push({ id: String(get('query_id')), user: String(get('user') ?? ''), elapsed: `${get('elapsed') ?? 0}s`, query: String(get('query') ?? '') });
        }
        return out;
      });
    } else {
      throw new Error(`暂不支持监控 ${conn.engine}`);
    }
  } catch (err: any) {
    error = err?.message ?? '监控失败';
  }
  return { engine: conn.engine, version, sampledAt, sections, sessions, error, sessionsError };
}

export async function killSession(
  store: Store,
  manager: ConnectionManager,
  connectionId: string,
  sessionId: string,
  opts: Pick<MonitorConnectionOptions, 'signal' | 'executionId'> = {},
): Promise<{ sql: string }> {
  const conn = store.getConnection(connectionId);
  if (!conn) throw new Error('连接不存在');
  const family = engineMeta(conn.engine).dialect;
  if (conn.engine === 'sqlite') throw new Error('SQLite 没有会话概念');
  let sql: string;
  let params: unknown[] = [];
  if (family === 'mysql' || family === 'mssql') {
    if (!/^\d+$/.test(sessionId)) throw new Error('会话 ID 必须是数字');
    sql = `KILL ${sessionId}`;
  } else if (family === 'postgres') {
    if (!/^\d+$/.test(sessionId)) throw new Error('会话 ID 必须是数字');
    sql = 'SELECT pg_terminate_backend($1)';
    params = [Number(sessionId)];
  } else if (family === 'oracle' || family === 'dm') {
    if (!/^\d+,\d+$/.test(sessionId)) throw new Error('Oracle 会话 ID 格式应为 sid,serial#');
    sql = `ALTER SYSTEM KILL SESSION ${quoteLiteral(sessionId, conn.engine)} IMMEDIATE`;
  } else if (family === 'clickhouse') {
    if (!/^[\w-]+$/.test(sessionId)) throw new Error('非法 query_id');
    sql = `KILL QUERY WHERE query_id = ${quoteLiteral(sessionId, conn.engine)}`;
  } else {
    throw new Error('该引擎不支持终止会话');
  }
  const started = Date.now();
  try {
    if (params.length) await manager.runParams(connectionId, sql, params, { database: conn.database, actor: 'user', signal: opts.signal, executionId: opts.executionId });
    else await manager.query(connectionId, sql, { database: conn.database, allowMulti: false, autoLimit: false, actor: 'user', signal: opts.signal, executionId: opts.executionId });
    store.addAudit({
      actor: 'user',
      connectionId,
      database: conn.database,
      tool: 'monitor.kill',
      sql,
      risk: 'destructive',
      approval: 'manual',
      status: 'ok',
      durationMs: Date.now() - started,
      meta: { sessionId },
    });
    return { sql };
  } catch (err: any) {
    store.addAudit({ actor: 'user', connectionId, database: conn.database, tool: 'monitor.kill', sql, risk: 'destructive', approval: 'manual', status: 'error', durationMs: Date.now() - started, meta: { sessionId, error: err.message } });
    throw err;
  }
}
