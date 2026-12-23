import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS } from '@aidb/core';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { executeStep } from '../src/pipeline/steps';
import type { StepContext, StepOutput } from '../src/pipeline/types';

// F-PL-3：db.write 必须整次写入原子；F-PL-1 的只读约束在运行期也要拦住。
// 用真实 SQLite 文件（不是 mock），失败后直接查库确认原数据还在。

function setup(seedSql: string) {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-pipeline-steps-'));
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  const file = join(dir, 'data.db');
  const seed = new DatabaseSync(file);
  seed.exec(seedSql);
  seed.close();
  const config = {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 't', secret: 'secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  const conn = store.createConnection({ name: 'steps', engine: 'sqlite', database: file });
  const settings = { ...DEFAULT_SETTINGS, features: { ...DEFAULT_SETTINGS.features, pipelines: true } };
  const ctx: StepContext = {
    store,
    manager,
    settings,
    config: config as any,
    workDir: dir,
    run: { id: 'run-1', batchAt: new Date().toISOString(), startedAt: new Date().toISOString(), trigger: 'manual', attempt: 1 },
    params: {},
    state: {},
    scope: { params: {}, state: {}, run: {}, steps: {} },
    credential: () => null,
    duckdb: async () => { throw new Error('this test does not use duckdb'); },
    shouldAbort: () => false,
    previewOnly: false,
  };
  return {
    store, manager, conn, ctx, dir,
    cleanup: async () => {
      await manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const input = (rows: Record<string, unknown>[]): StepOutput => ({ rows, columns: Object.keys(rows[0] ?? {}) });

test('db.write replace 中途失败：整次写入回滚，原表数据仍在', async () => {
  const s = setup("CREATE TABLE atomic_t (id INTEGER PRIMARY KEY, note TEXT NOT NULL); INSERT INTO atomic_t VALUES (1, 'seed-a'), (2, 'seed-b');");
  try {
    const step = { id: 'save', type: 'db.write', with: { connectionId: s.conn.id, table: 'atomic_t', mode: 'replace', batchRows: 1 } } as any;
    const rows = [
      { id: 10, note: 'new-10' },
      { id: 11, note: null },
    ];
    await assert.rejects(() => executeStep(step, input(rows), s.ctx));
    const db = new DatabaseSync((s.conn as any).database);
    try {
      const after = db.prepare('SELECT id, note FROM atomic_t ORDER BY id').all() as Array<{ id: number; note: string }>;
      assert.deepEqual(after.map((row) => [Number(row.id), row.note]), [[1, 'seed-a'], [2, 'seed-b']], '失败后必须回到写入前的原数据，不能留下空表/半批');
    } finally {
      db.close();
    }
  } finally {
    await s.cleanup();
  }
});

test('db.write delete_insert 中途失败：删掉的原行也随事务回滚', async () => {
  const s = setup("CREATE TABLE atomic_di (id INTEGER PRIMARY KEY, note TEXT NOT NULL); INSERT INTO atomic_di VALUES (1, 'old-1'), (2, 'old-2'), (3, 'old-3');");
  try {
    const step = { id: 'save', type: 'db.write', with: { connectionId: s.conn.id, table: 'atomic_di', mode: 'delete_insert', keyColumns: ['id'], batchRows: 1 } } as any;
    await assert.rejects(() => executeStep(step, input([{ id: 1, note: 'new-1' }, { id: 2, note: null }]), s.ctx));
    const db = new DatabaseSync((s.conn as any).database);
    try {
      const after = db.prepare('SELECT id, note FROM atomic_di ORDER BY id').all() as Array<{ id: number; note: string }>;
      assert.deepEqual(after.map((row) => [Number(row.id), row.note]), [[1, 'old-1'], [2, 'old-2'], [3, 'old-3']]);
    } finally {
      db.close();
    }
  } finally {
    await s.cleanup();
  }
});

test('db.write 成功路径：事务提交后整表替换完成', async () => {
  const s = setup("CREATE TABLE atomic_ok (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO atomic_ok VALUES (1, 'old');");
  try {
    const step = { id: 'save', type: 'db.write', with: { connectionId: s.conn.id, table: 'atomic_ok', mode: 'replace' } } as any;
    const out = await executeStep(step, input([{ id: 7, note: 'new-7' }, { id: 8, note: 'new-8' }]), s.ctx);
    assert.equal(out.meta?.atomic, true);
    const db = new DatabaseSync((s.conn as any).database);
    try {
      const after = db.prepare('SELECT id, note FROM atomic_ok ORDER BY id').all() as Array<{ id: number; note: string }>;
      assert.deepEqual(after.map((row) => [Number(row.id), row.note]), [[7, 'new-7'], [8, 'new-8']]);
    } finally {
      db.close();
    }
  } finally {
    await s.cleanup();
  }
});

test('db.query 运行期拒绝写语句，表不会被删改', async () => {
  const s = setup("CREATE TABLE safe_read (id INTEGER PRIMARY KEY); INSERT INTO safe_read VALUES (1);");
  try {
    for (const sql of ['DELETE FROM safe_read', 'DROP TABLE safe_read', 'UPDATE safe_read SET id = 2']) {
      const step = { id: 'q', type: 'db.query', with: { connectionId: s.conn.id, sql } } as any;
      await assert.rejects(() => executeStep(step, input([]), s.ctx), (err: any) => err.code === 'PIPELINE_SQL_READONLY');
    }
    const db = new DatabaseSync((s.conn as any).database);
    try {
      const after = db.prepare('SELECT id FROM safe_read').all() as Array<{ id: number }>;
      assert.deepEqual(after.map((row) => Number(row.id)), [1]);
    } finally {
      db.close();
    }
  } finally {
    await s.cleanup();
  }
});

test('db.query 仍能正常执行只读查询', async () => {
  const s = setup("CREATE TABLE safe_read_ok (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO safe_read_ok VALUES (1, 'a'), (2, 'b');");
  try {
    const step = { id: 'q', type: 'db.query', with: { connectionId: s.conn.id, sql: 'SELECT id, note FROM safe_read_ok ORDER BY id' } } as any;
    const out = await executeStep(step, input([]), s.ctx);
    assert.equal(out.rows.length, 2);
    assert.equal(out.rows[0].note, 'a');
  } finally {
    await s.cleanup();
  }
});
// P1-2：内部原子写入对 MySQL / PostgreSQL 协议别名放行，但沿用同一 TransactionDriver，且隐式提交 DDL 仍拒绝。
function aliasSetup(engine: 'mariadb' | 'timescale' | 'clickhouse') {
  const s = setup('CREATE TABLE alias_t (id INTEGER PRIMARY KEY, note TEXT);');
  const conn = s.store.createConnection({ name: 'alias', engine, database: 'app' });
  const calls: string[] = [];
  const driver = {
    engine,
    test: async () => ({ ok: true, latencyMs: 1 }),
    listDatabases: async () => ['app'],
    describe: async () => [{ name: 'alias_t', type: 'table', columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'note', type: 'TEXT', nullable: true, primaryKey: false },
    ] }],
    run: async (sql: string) => { calls.push('run:' + sql); return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 }; },
    runParams: async (sql: string) => { calls.push('params:' + sql); return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 }; },
    beginTransaction: async (sid: string) => { calls.push('begin:' + sid); },
    runInTransaction: async (sid: string, sql: string) => { calls.push('tx:' + sql); return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 }; },
    commitTransaction: async (sid: string) => { calls.push('commit:' + sid); },
    rollbackTransaction: async (sid: string) => { calls.push('rollback:' + sid); },
    close: async () => undefined,
  };
  (s.manager as any).clients.set(conn.id, { driver, close: async () => undefined });
  return { ...s, aliasConn: conn, calls };
}

test('db.write 对 MariaDB 别名通过事务原子写入，后续语句走固定事务连接', async () => {
  const s = aliasSetup('mariadb');
  try {
    const step = { id: 'save', type: 'db.write', with: { connectionId: s.aliasConn.id, table: 'alias_t', mode: 'append', batchRows: 1 } } as any;
    const out = await executeStep(step, input([{ id: 1, note: 'a' }, { id: 2, note: 'b' }]), s.ctx);
    assert.equal(out.meta?.atomic, true);
    assert.equal(s.calls.filter((c) => c.startsWith('begin:')).length, 1);
    assert.equal(s.calls.filter((c) => c.startsWith('tx:INSERT')).length, 2);
    assert.equal(s.calls.filter((c) => c.startsWith('commit:')).length, 1);
    assert.equal(s.calls.some((c) => c.startsWith('params:')), false, '别名事务写入不能绕开固定连接');
  } finally {
    await s.cleanup();
  }
});

test('db.write 对 MariaDB 别名的建表 / 整表替换仍按隐式提交 DDL 拒绝，不触碰驱动', async () => {
  const s = aliasSetup('mariadb');
  try {
    const replace = { id: 'save', type: 'db.write', with: { connectionId: s.aliasConn.id, table: 'alias_t', mode: 'replace' } } as any;
    await assert.rejects(() => executeStep(replace, input([{ id: 1, note: 'x' }]), s.ctx), (e: any) => e.code === 'PIPELINE_ATOMIC_UNSUPPORTED');
    const create = { id: 'save', type: 'db.write', with: { connectionId: s.aliasConn.id, table: 'not_there', mode: 'append' } } as any;
    await assert.rejects(() => executeStep(create, input([{ id: 1 }]), s.ctx), (e: any) => e.code === 'PIPELINE_ATOMIC_UNSUPPORTED');
    assert.equal(s.calls.some((c) => c.startsWith('begin:')), false, '拒绝发生在开启事务之前');
  } finally {
    await s.cleanup();
  }
});

test('db.write 对不在内部原子写入谓词里的 ClickHouse 仍拒绝', async () => {
  const s = aliasSetup('clickhouse');
  try {
    const step = { id: 'save', type: 'db.write', with: { connectionId: s.aliasConn.id, table: 'alias_t', mode: 'append' } } as any;
    await assert.rejects(() => executeStep(step, input([{ id: 1, note: 'x' }]), s.ctx), (e: any) => e.code === 'PIPELINE_ATOMIC_UNSUPPORTED');
    assert.equal(s.calls.some((c) => c.startsWith('begin:')), false);
  } finally {
    await s.cleanup();
  }
});
