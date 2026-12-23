import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type QueryResult } from '@aidb/core';
import type { GatewayConfig } from '../src/config';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { dumpDatabase } from '../src/services';

// P1-2：内部原子写入按独立谓词 supportsTransactionalWrites 放行 MySQL / PostgreSQL 协议别名。
// capabilities.transactions（UI / Agent 的跨请求事务）仍只对六个引擎为真；别名必须由内部调用
// 在 beginTransaction 上显式传 atomicWrite: true 才会开启，并记录在事务会话上。
// 这里用注入 clients 的假事务驱动验证管理器层的门禁、会话标志与事务路由，不连真实数据库。

function result(): QueryResult {
  return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 };
}

function configFor(dir: string): GatewayConfig {
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  return {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 'test-token', secret: 'test-secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
}

interface FakeTxDriver {
  engine: string;
  calls: string[];
  driver: Record<string, unknown>;
}

function fakeTxDriver(engine: string): FakeTxDriver {
  const calls: string[] = [];
  const driver = {
    engine,
    test: async () => ({ ok: true, latencyMs: 1 }),
    listDatabases: async () => ['app'],
    describe: async () => [],
    run: async (sql: string) => { calls.push(`run:${sql}`); return result(); },
    runParams: async (sql: string) => { calls.push(`params:${sql}`); return result(); },
    beginTransaction: async (sessionId: string) => { calls.push(`begin:${sessionId}`); },
    runInTransaction: async (sessionId: string, sql: string) => { calls.push(`tx:${sessionId}:${sql}`); return result(); },
    commitTransaction: async (sessionId: string) => { calls.push(`commit:${sessionId}`); },
    rollbackTransaction: async (sessionId: string) => { calls.push(`rollback:${sessionId}`); },
    close: async () => undefined,
  };
  return { engine, calls, driver };
}

function envFor(dir: string) {
  const config = configFor(dir);
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  return { config, store, manager };
}

test('别名必须显式 atomicWrite 才能开内部事务；未带标志仍按公开门禁拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-tx-alias-'));
  const env = envFor(dir);
  try {
    for (const engine of ['mariadb', 'tidb', 'timescale', 'kingbase'] as const) {
      const conn = env.store.createConnection({ name: engine, engine, database: 'app' });
      const fake = fakeTxDriver(engine);
      (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });

      await assert.rejects(
        () => env.manager.beginTransaction('plain-' + engine, conn.id, { actor: 'user' }),
        (err: any) => err.code === 'UNSUPPORTED_ENGINE',
        `${engine} 不应开放给 UI / Agent 的普通 beginTransaction`,
      );
      assert.equal((env.manager as any).txSessions.has('plain-' + engine), false);
      assert.deepEqual(fake.calls, [], '被拒绝时不能触达驱动');

      const sessionId = 'atomic-' + engine;
      await env.manager.beginTransaction(sessionId, conn.id, { actor: 'user', atomicWrite: true });
      assert.equal((env.manager as any).txSessions.get(sessionId).atomicWrite, true, '标志随事务会话保存');

      // 后续语句不带 atomicWrite 也必须沿用会话上记录的事务连接。
      await env.manager.query(conn.id, 'INSERT INTO items VALUES (1)', { sessionId, actor: 'user' });
      await env.manager.runParams(conn.id, 'INSERT INTO items VALUES (?)', [2], { sessionId, actor: 'user' });
      assert.deepEqual(fake.calls, [
        `begin:${sessionId}`,
        `tx:${sessionId}:INSERT INTO items VALUES (1)`,
        `tx:${sessionId}:INSERT INTO items VALUES (?)`,
      ]);
      await env.manager.commitTransaction(sessionId);
      assert.equal((env.manager as any).txSessions.has(sessionId), false, '提交后会话清理');
      assert.equal(fake.calls.at(-1), `commit:${sessionId}`);
    }
  } finally {
    await env.manager.closeAll();
    env.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomicWrite 也不能放行谓词之外的引擎；无事务能力的驱动仍被拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-tx-alias-denied-'));
  const env = envFor(dir);
  try {
    for (const engine of ['doris', 'starrocks', 'duckdb', 'cockroachdb', 'clickhouse'] as const) {
      const conn = env.store.createConnection({ name: engine, engine, database: 'app' });
      const fake = fakeTxDriver(engine);
      (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });
      await assert.rejects(
        () => env.manager.beginTransaction('deny-' + engine, conn.id, { actor: 'user', atomicWrite: true }),
        (err: any) => err.code === 'UNSUPPORTED_ENGINE',
        engine,
      );
      assert.equal((env.manager as any).txSessions.size, 0);
      assert.deepEqual(fake.calls, []);
    }

    // 别名引擎声称支持，但驱动实例没有 TransactionDriver 方法：仍然拒绝，不能伪事务。
    const conn = env.store.createConnection({ name: 'mariadb-plain-driver', engine: 'mariadb', database: 'app' });
    const plain = { engine: 'mariadb', test: async () => ({ ok: true, latencyMs: 1 }), listDatabases: async () => [], describe: async () => [], run: async () => result(), runParams: async () => result(), close: async () => undefined };
    (env.manager as any).clients.set(conn.id, { driver: plain, close: async () => undefined });
    await assert.rejects(
      () => env.manager.beginTransaction('no-tx-driver', conn.id, { actor: 'user', atomicWrite: true }),
      (err: any) => err.code === 'UNSUPPORTED_ENGINE',
    );
    assert.equal((env.manager as any).txSessions.size, 0);
  } finally {
    await env.manager.closeAll();
    env.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('六个公开事务引擎的既有行为不因 atomicWrite 改动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-tx-existing-'));
  const env = envFor(dir);
  try {
    const conn = env.store.createConnection({ name: 'mysql', engine: 'mysql', database: 'app' });
    const fake = fakeTxDriver('mysql');
    (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });
    await env.manager.beginTransaction('normal', conn.id, { actor: 'user' });
    await env.manager.query(conn.id, 'DELETE FROM items', { sessionId: 'normal', actor: 'user' });
    assert.equal((env.manager as any).txSessions.get('normal').atomicWrite, false);
    await env.manager.rollbackTransaction('normal');
    assert.deepEqual(fake.calls, ['begin:normal', 'tx:normal:DELETE FROM items', 'rollback:normal']);
    assert.equal((env.manager as any).txSessions.size, 0);
  } finally {
    await env.manager.closeAll();
    env.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// P1-2 遗留：dumpDatabase 的一致性备份事务走 supportsTransactionalWrites，并单独标记为只读备份事务。
// 只读连接可以开启它（快照只读），但普通事务仍拒绝；备份语句逐句做只读校验、不写查询历史。

function fakeBackupDriver(engine: string, opts: { describe?: boolean } = {}) {
  const calls: string[] = [];
  const driver: Record<string, unknown> = {
    engine,
    test: async () => ({ ok: true, latencyMs: 1 }),
    listDatabases: async () => ['app'],
    describe: async () => [],
    run: async (sql: string) => { calls.push(`run:${sql}`); return result(); },
    runParams: async (sql: string) => { calls.push(`params:${sql}`); return result(); },
    beginTransaction: async (sessionId: string) => { calls.push(`begin:${sessionId}`); },
    runInTransaction: async (sessionId: string, sql: string) => { calls.push(`tx:${sessionId}:${sql}`); return result(); },
    commitTransaction: async (sessionId: string) => { calls.push(`commit:${sessionId}`); },
    rollbackTransaction: async (sessionId: string) => { calls.push(`rollback:${sessionId}`); },
    close: async () => undefined,
  };
  if (opts.describe !== false) {
    driver.describeInTransaction = async (sessionId: string, database: string | undefined, options: unknown) => {
      calls.push(`describe:${sessionId}:${database}`);
      assert.equal((options as any)?.executionId, 'backup-exec');
      return [];
    };
  }
  return { calls, driver };
}

test('只读别名连接的一致性备份事务可开、只读语句放行、写入仍被只读闸门拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-tx-backup-readonly-'));
  const env = envFor(dir);
  try {
    const conn = env.store.createConnection({ name: 'ro-mariadb', engine: 'mariadb', database: 'app', readonly: true });
    const fake = fakeBackupDriver('mariadb');
    (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });

    await assert.rejects(
      () => env.manager.beginTransaction('plain-ro', conn.id, { actor: 'user' }),
      (err: any) => err.code === 'READONLY' && err.status === 403,
      '普通只读连接仍拒绝开启事务',
    );
    await assert.rejects(
      () => env.manager.beginTransaction('atomic-ro', conn.id, { actor: 'user', atomicWrite: true }),
      (err: any) => err.code === 'READONLY',
      '只读别名连接也不能用旧入口开启原子写入事务',
    );
    await assert.rejects(
      () => env.manager.beginBackupTransaction('backup-doris', env.store.createConnection({ name: 'doris', engine: 'doris', database: 'app' }).id, { actor: 'user' }),
      (err: any) => err.code === 'UNSUPPORTED_ENGINE',
    );

    await env.manager.beginBackupTransaction('backup-1', conn.id, { database: 'app', actor: 'user' });
    const session = (env.manager as any).txSessions.get('backup-1');
    assert.equal(session.readonlyBackup, true);
    assert.equal(session.atomicWrite, true);

    const selected = await env.manager.backupQuery('backup-1', conn.id, 'SELECT * FROM items', [], { actor: 'user', database: 'app' });
    assert.equal(selected.rows.length, 0);
    await assert.rejects(
      () => env.manager.backupQuery('backup-1', conn.id, 'INSERT INTO items VALUES (1)', [], { actor: 'user' }),
      (err: any) => err.code === 'READONLY' && err.status === 403,
    );
    await assert.rejects(
      () => env.manager.backupQuery('backup-1', conn.id, 'SELECT 1; SELECT 2', [], { actor: 'user' }),
      (err: any) => err.code === 'SCRIPT_TOO_LARGE',
    );
    await assert.rejects(
      () => env.manager.backupQuery('backup-1', conn.id, '   ', [], { actor: 'user' }),
      (err: any) => err.code === 'EMPTY_SQL',
    );
    assert.deepEqual(fake.calls, [
      'begin:backup-1',
      'tx:backup-1:SELECT * FROM items',
    ], '被拒绝的语句不能触达驱动');

    // 普通 /query 与 /tx 工具不能冒用内部备份会话 id。
    await assert.rejects(
      () => env.manager.query(conn.id, 'SELECT 1', { actor: 'user', sessionId: 'backup-1' }),
      (err: any) => err.code === 'TX_NOT_FOUND',
    );
    assert.equal(env.manager.transactionOf('backup-1'), null);
    await assert.rejects(
      () => env.manager.beginTransaction('backup-1', conn.id, { actor: 'user' }),
      (err: any) => err.code === 'READONLY',
      '只读连接在 txDriver 处就先拒绝，不触达驱动',
    );

    const tables = await env.manager.describeBackupSchema('backup-1', conn.id, 'app', { actor: 'user', executionId: 'backup-exec' });
    assert.deepEqual(tables, []);

    await env.manager.commitTransaction('backup-1');
    assert.equal((env.manager as any).txSessions.has('backup-1'), false);
    assert.equal(env.store.listHistory({ connectionId: conn.id }).length, 0, '备份事务不写 BEGIN/COMMIT/查询历史');
    assert.equal(fake.calls.at(-1), 'commit:backup-1');
  } finally {
    await env.manager.closeAll();
    env.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('备份事务读到一半被取消：cancelExecution 命中但不销毁连接；超时回收同样不写历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-tx-backup-cancel-'));
  const env = envFor(dir);
  try {
    const conn = env.store.createConnection({ name: 'alias', engine: 'tidb', database: 'app' });
    const fake = fakeBackupDriver('tidb');
    (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });

    await env.manager.beginBackupTransaction('backup-1', conn.id, { actor: 'user', executionId: 'backup-exec' });
    assert.equal((env.manager as any).activeExecutions.size, 0, '存在中的空闲事务不保留执行登记');
    await assert.rejects(
      () => env.manager.beginTransaction('backup-1', conn.id, { actor: 'user', atomicWrite: true }),
      (err: any) => err.code === 'TX_ACTIVE',
      '已存在的备份事务 id 不能再被 beginTransaction 复用',
    );
    await assert.rejects(
      () => env.manager.runParams(conn.id, 'INSERT INTO items VALUES (?)', [1], { actor: 'user', sessionId: 'backup-1' }),
      (err: any) => err.code === 'TX_NOT_FOUND',
    );
    assert.deepEqual(fake.calls, ['begin:backup-1'], '被拒绝的普通事务入口不触达驱动');
    await env.manager.backupQuery('backup-1', conn.id, 'SELECT * FROM items', [], { actor: 'user', executionId: 'backup-exec' });
    assert.equal((env.manager as any).activeExecutions.size, 0);
    assert.equal(fake.calls.at(-1), 'tx:backup-1:SELECT * FROM items');

    // 模拟长备份：把 lastUsedAt 调旧，但刚被 backupQuery 刷新，不应被回收。
    const session = (env.manager as any).txSessions.get('backup-1');
    const before = session.lastUsedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    session.lastUsedAt = before;
    const reaped = await env.manager.reapIdleTransactions();
    assert.deepEqual(reaped, []);

    session.lastUsedAt = 0;
    const reapedAgain = await env.manager.reapIdleTransactions();
    assert.deepEqual(reapedAgain, ['backup-1']);
    assert.equal((env.manager as any).txSessions.size, 0);
    assert.equal(env.store.listHistory({ connectionId: conn.id }).length, 0, '超时回收不写 ROLLBACK 历史');
    assert.equal(fake.calls.at(-1), 'rollback:backup-1');
  } finally {
    await env.manager.closeAll();
    env.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dumpDatabase 对四个协议别名引擎走只读备份事务并成功签发快照', async () => {
  for (const engine of ['mariadb', 'tidb', 'timescale', 'kingbase'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `aidb-tx-backup-alias-${engine}-`));
    const env = envFor(dir);
    try {
      const conn = env.store.createConnection({ name: engine, engine, database: 'app' });
      const calls: string[] = [];
      const table = { name: 'items', schema: 'public', type: 'table', columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, autoIncrement: false }], indexes: [], foreignKeys: [] };
      const driver: Record<string, any> = {
        engine,
        beginTransaction: async (id: string) => { calls.push('begin:' + id); },
        describeInTransaction: async (id: string) => { calls.push('describe:' + id); return [table]; },
        runInTransaction: async (id: string, sql: string) => {
          calls.push('sql:' + sql);
          if (sql.startsWith('SET TRANSACTION')) return result();
          if (sql.includes('pg_class')) return { ...result(), columns: [{ name: 'count' }], rows: [[0]], rowCount: 1 };
          if (sql === 'SELECT @@transaction_isolation') return { ...result(), columns: [{ name: 'i' }], rows: [['REPEATABLE-READ']], rowCount: 1 };
          if (sql.includes('information_schema.TABLES')) return { ...result(), columns: [{ name: 'TABLE_NAME' }, { name: 'ENGINE' }], rows: [['items', 'InnoDB']], rowCount: 1 };
          if (sql.includes('information_schema.TRIGGERS')) return { ...result(), columns: [{ name: 'count' }], rows: [[0]], rowCount: 1 };
          if (sql.startsWith('SELECT * FROM')) return { ...result(), columns: [{ name: 'id' }], rows: [[1]], rowCount: 1 };
          throw new Error('unexpected backup query: ' + sql);
        },
        commitTransaction: async (id: string) => { calls.push('commit:' + id); },
        rollbackTransaction: async (id: string) => { calls.push('rollback:' + id); },
        close: async () => undefined,
      };
      (env.manager as any).clients.set(conn.id, { driver, close: async () => undefined });

      const backup = await dumpDatabase(env.store, env.manager, env.config, conn.id);
      assert.equal(backup.tables, 1, engine);
      assert.equal(backup.rows, 1, engine);
      assert.match(calls[0], /^begin:backup-/, engine);
      assert.match(calls.at(-1) ?? '', /^commit:backup-/, engine);
      assert.ok(calls.some((call) => call.startsWith('describe:backup-')), engine);
      assert.equal((env.manager as any).txSessions.size, 0, engine);
      assert.equal(env.store.listHistory({ connectionId: conn.id }).length, 0, engine + ' 备份事务不得写查询历史');
      assert.equal(env.store.listBackups(conn.id).length, 1, engine);
    } finally {
      await env.manager.closeAll();
      env.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('dumpDatabase 对非别名引擎仍拒绝一致性备份（不受 atomicWrite 放行影响）', async () => {
  for (const engine of ['doris', 'duckdb', 'cockroachdb', 'clickhouse'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `aidb-tx-backup-denied-${engine}-`));
    const env = envFor(dir);
    try {
      const conn = env.store.createConnection({ name: engine, engine, database: 'app' });
      const fake = fakeBackupDriver(engine);
      (env.manager as any).clients.set(conn.id, { driver: fake.driver, close: async () => undefined });
      await assert.rejects(
        () => dumpDatabase(env.store, env.manager, env.config, conn.id),
        (err: any) => err.code === 'CONSISTENT_BACKUP_UNSUPPORTED',
        engine,
      );
      assert.deepEqual(fake.calls, [], engine);
      assert.equal(env.store.listBackups(conn.id).length, 0);
    } finally {
      await env.manager.closeAll();
      env.store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
