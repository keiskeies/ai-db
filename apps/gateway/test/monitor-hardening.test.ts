import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitorConnection, killSession } from '../src/features/monitor';

const Q = (columns: string[], rows: unknown[][]): any => ({ columns: columns.map((name) => ({ name })), rows, rowCount: rows.length, durationMs: 1 });
const BATCH = (result: any): any => ({ sets: [result], messages: [], durationMs: 1 });

function fakeStore(conn: any, audits: any[] = []) {
  return {
    getConnection: (id: string) => (id === conn.id ? conn : undefined),
    addAudit: (entry: any) => audits.push(entry),
  } as any;
}

test('monitor: DuckDB 明确报不支持，不再落入 SQLite PRAGMA 分支', async () => {
  const calls: any[] = [];
  const manager = { query: async (...args: any[]) => { calls.push(args); return BATCH(Q(['x'], [[1]])); }, schema: async () => [] } as any;
  const store = fakeStore({ id: 'duck', name: 'duck', engine: 'duckdb', database: 'x.db' });
  const result = await monitorConnection(store, manager, 'duck');
  assert.equal(result.engine, 'duckdb');
  assert.match(result.error ?? '', /暂不支持监控 duckdb/);
  assert.equal(result.sections.length, 0);
  assert.equal(calls.length, 0, '没有执行任何 PRAGMA/sqlite_version 语句');
});

test('monitor: SQLite 走 manager.query，透传 signal/executionId/timeoutMs，分区正常', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-monitor-test-'));
  try {
    const dbFile = join(dir, 'a.db');
    writeFileSync(dbFile, Buffer.alloc(1024));
    const opts: any[] = [];
    const manager = {
      query: async (_id: string, sql: string, o: any) => {
        opts.push({ sql, o });
        if (sql.includes('sqlite_version')) return BATCH(Q(['v'], [['3.45.0']]));
        if (sql.includes('page_count')) return BATCH(Q(['page_count'], [[8]]));
        if (sql.includes('page_size')) return BATCH(Q(['page_size'], [[4096]]));
        if (sql.includes('freelist_count')) return BATCH(Q(['freelist_count'], [[2]]));
        if (sql.includes('journal_mode')) return BATCH(Q(['journal_mode'], [['wal']]));
        throw new Error('unexpected sql: ' + sql);
      },
      schema: async (_id: string, _db: any, _r: boolean, _ttl: number, o: any) => {
        assert.equal(o.signal, controller.signal);
        assert.equal(o.executionId, 'exec-1');
        assert.equal(o.timeoutMs, 1500);
        return [{ tables: [{ type: 'table', name: 't', rowEstimate: 12 }, { type: 'view', name: 'v' }] }];
      },
    } as any;
    const controller = new AbortController();
    const store = fakeStore({ id: 's', name: 's', engine: 'sqlite', database: dbFile });
    const result = await monitorConnection(store, manager, 's', { signal: controller.signal, executionId: 'exec-1', timeoutMs: 1500 });
    assert.equal(result.error, undefined);
    assert.equal(result.version, 'SQLite 3.45.0');
    assert.equal(result.sections.length, 2);
    assert.equal(result.sections[0].title, '数据库');
    assert.ok(result.sections[0].items.length > 0);
    assert.equal(result.sections[1].title, '对象');
    const objItems = result.sections[1].items;
    assert.equal(objItems.find((i) => i.label === '表')?.value, 1);
    assert.equal(objItems.find((i) => i.label === '视图')?.value, 1);
    for (const { o } of opts) {
      assert.equal(o.actor, 'user');
      assert.equal(o.allowMulti, false);
      assert.equal(o.autoLimit, false);
      assert.equal(o.signal, controller.signal);
      assert.equal(o.executionId, 'exec-1');
      assert.equal(o.timeoutMs, 1500);
      assert.equal(o.database, dbFile);
      assert.equal(o.skipHistory, true, '监控轮询不写查询历史');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('monitor: 会话列表失败只写 sessionsError，指标分区不受影响', async () => {
  const manager = {
    query: async (_id: string, sql: string) => {
      if (sql === 'SELECT VERSION() AS v') return BATCH(Q(['v'], [['8.0.36']]));
      if (sql.startsWith('SHOW GLOBAL STATUS')) return BATCH(Q(['Variable_name', 'Value'], [['Uptime', '7200'], ['Threads_connected', '3'], ['Queries', '100'], ['Slow_queries', '1'], ['Innodb_buffer_pool_read_requests', '50'], ['Bytes_received', '2048'], ['Bytes_sent', '4096']]));
      if (sql.startsWith('SHOW VARIABLES')) return BATCH(Q(['Variable_name', 'Value'], [['max_connections', '151']]));
      if (sql.startsWith('SHOW FULL PROCESSLIST')) throw new Error('processlist denied');
      throw new Error('unexpected sql: ' + sql);
    },
  } as any;
  const store = fakeStore({ id: 'm', name: 'm', engine: 'mysql', database: 'app' });
  const result = await monitorConnection(store, manager, 'm');
  assert.equal(result.error, undefined);
  assert.equal(result.sessionsError, 'processlist denied');
  assert.deepEqual(result.sessions, []);
  assert.equal(result.version, '8.0.36');
  assert.deepEqual(result.sections.map((s) => s.title), ['运行状态', '网络']);
  assert.ok(result.sections.every((s) => !s.error));
});

test('monitor: 单条指标语句失败只标记该分区 error，其它分区仍返回', async () => {
  const manager = {
    query: async (_id: string, sql: string) => {
      if (sql === 'SELECT VERSION() AS v') return BATCH(Q(['v'], [['8.0.36']]));
      if (sql.startsWith('SHOW GLOBAL STATUS')) return BATCH(Q(['Variable_name', 'Value'], [['Uptime', '1']]));
      if (sql.startsWith('SHOW VARIABLES')) throw new Error('variables denied');
      if (sql.startsWith('SHOW FULL PROCESSLIST')) return BATCH(Q(['Id'], [['7']]));
      throw new Error('unexpected sql: ' + sql);
    },
  } as any;
  const store = fakeStore({ id: 'm', name: 'm', engine: 'mysql', database: 'app' });
  const result = await monitorConnection(store, manager, 'm');
  assert.equal(result.error, undefined);
  const status = result.sections.find((s) => s.title === '运行状态');
  const network = result.sections.find((s) => s.title === '网络');
  assert.match(status?.error ?? '', /variables denied/);
  assert.equal(network?.error, undefined);
  assert.equal(result.sessionsError, undefined);
  assert.deepEqual(result.sessions.map((s) => s.id), ['7']);
});

test('killSession: mysql 数字 id，透传 signal/executionId 并记审计', async () => {
  const audits: any[] = [];
  const calls: any[] = [];
  const manager = { query: async (...args: any[]) => { calls.push(args); return BATCH(Q([], [])); } } as any;
  const store = fakeStore({ id: 'm', name: 'm', engine: 'mysql', database: 'app' }, audits);
  await killSession(store, manager, 'm', '42', { signal: new AbortController().signal, executionId: 'e9' });
  assert.equal(calls[0][1], 'KILL 42');
  assert.equal(calls[0][2].executionId, 'e9');
  assert.ok(calls[0][2].signal instanceof AbortSignal);
  assert.equal(calls[0][2].allowMulti, false);
  assert.equal(audits[0].tool, 'monitor.kill');
  assert.equal(audits[0].status, 'ok');
});

test('killSession: 非数字会话 id 被拒，不执行 SQL', async () => {
  const calls: any[] = [];
  const manager = { query: async (...args: any[]) => { calls.push(args); return BATCH(Q([], [])); } } as any;
  const store = fakeStore({ id: 'm', name: 'm', engine: 'mysql', database: 'app' });
  await assert.rejects(killSession(store, manager, 'm', '1; DROP TABLE x'), /会话 ID 必须是数字/);
  assert.equal(calls.length, 0);
});

test('killSession: Oracle 与 ClickHouse 的 quoteLiteral 带引擎', async () => {
  const calls: any[] = [];
  const manager = { query: async (_id: string, sql: string) => { calls.push(sql); return BATCH(Q([], [])); } } as any;
  const oracleStore = fakeStore({ id: 'o', name: 'o', engine: 'oracle', database: 'orcl' });
  await killSession(oracleStore, manager, 'o', '12,34');
  assert.match(calls[0], /^ALTER SYSTEM KILL SESSION '12,34' IMMEDIATE$/);
  const chStore = fakeStore({ id: 'c', name: 'c', engine: 'clickhouse', database: 'default' });
  await killSession(chStore, manager, 'c', 'q-1');
  assert.match(calls[1], /^KILL QUERY WHERE query_id = 'q-1'$/);
});

test('killSession: DuckDB 不被当成 SQLite 的「没有会话概念」', async () => {
  const store = fakeStore({ id: 'd', name: 'd', engine: 'duckdb', database: 'x' });
  const manager = { query: async () => BATCH(Q([], [])) } as any;
  await assert.rejects(killSession(store, manager, 'd', '1'), /该引擎不支持终止会话/);
});
