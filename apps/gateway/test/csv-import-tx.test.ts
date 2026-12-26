import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS } from '@aidb/core';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { coerceValue, importCsv } from '../src/services';
import { insertBatchSize } from '../src/features/transfer';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-csv-import-'));
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  const config = {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 't', secret: 'secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  return {
    dir, config, store, manager,
    cleanup: async () => {
      await manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seedDatabase(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

function readCount(path: string): number {
  const db = new DatabaseSync(path);
  const row = db.prepare('SELECT COUNT(*) AS n FROM import_items').get() as { n: number | bigint };
  db.close();
  return Number(row.n);
}

test('insertBatchSize：按方言绑定参数上限折算，宽表自动降低每批行数', () => {
  assert.equal(insertBatchSize('sqlite', 200), 163);
  assert.equal(insertBatchSize('sqlite', 1), 200);
  assert.equal(insertBatchSize('sqlite', 32766), 1);
  assert.equal(insertBatchSize('postgresql', 400), 163);
  assert.equal(insertBatchSize('postgresql', 1), 200);
  assert.equal(insertBatchSize('mysql', 400), 163);
  assert.equal(insertBatchSize('mysql', 200), 200);
  assert.equal(insertBatchSize('mariadb', 400), 163);
  assert.equal(insertBatchSize('sqlserver', 15), 133);
  assert.equal(insertBatchSize('sqlserver', 1), 200);
  assert.equal(insertBatchSize('oracle', 100), 200);
  assert.equal(insertBatchSize('oracle', 1), 200);
  assert.equal(insertBatchSize('sqlite', 0), 200, 'columnCount 0 也应按 1 列处理而不是除零');
});

test('coerceValue：BIGINT 超安全整数保留原字符串，安全整数仍为 number', () => {
  assert.equal(coerceValue('9007199254740993', 'BIGINT'), '9007199254740993');
  assert.equal(coerceValue('9223372036854775807', 'BIGINT'), '9223372036854775807');
  assert.equal(coerceValue('-9223372036854775808', 'BIGINT'), '-9223372036854775808');
  assert.equal(coerceValue('9007199254740991', 'BIGINT'), 9007199254740991);
  assert.equal(coerceValue('42', 'INTEGER'), 42);
  assert.equal(coerceValue('-7', 'INT'), -7);
  assert.equal(coerceValue('42', 'BIGSERIAL'), 42);
  assert.equal(coerceValue('abc', 'BIGINT'), 'abc', '非数字文本维持原样');
  assert.equal(coerceValue('', 'BIGINT'), null);
  assert.equal(coerceValue(null, 'BIGINT'), null);
  assert.equal(coerceValue(undefined, 'BIGINT'), null);
  assert.equal(coerceValue('', 'TEXT'), '');
  assert.equal(coerceValue('1.5', 'DECIMAL(10,2)'), 1.5);
  assert.equal(coerceValue('1.50', 'numeric'), 1.5);
  assert.equal(coerceValue('1.5', 'BIGINT'), 1.5, '整型列上的小数文本维持旧行为');
});

test('importCsv：多批写入中途失败，整次导入回滚（第一轮 200 行也不留下）', async () => {
  const env = setup();
  try {
    const dbPath = join(env.dir, 'import-target.db');
    seedDatabase(dbPath, 'CREATE TABLE import_items (id INTEGER PRIMARY KEY, name TEXT)');
    const conn = env.store.createConnection({ name: 'import target', engine: 'sqlite', database: dbPath });
    const ids = Array.from({ length: 249 }, (_, i) => i + 1);
    const csv = ['id,name', ...ids.map((id) => `${id},row-${id}`), '1,duplicate'].join('\n') + '\n';
    await assert.rejects(
      () => importCsv(env.store, env.manager, env.config as any, conn.id, { table: 'import_items', csv, hasHeader: true }),
      (err: any) => {
        assert.equal(err.code, 'IMPORT_FAILED');
        assert.match(err.message, /已回滚/);
        return true;
      },
    );
    assert.equal(readCount(dbPath), 0, '第一轮 200 行必须在同一事务里被回滚');
    // 连接仍可用：事务会话已清理，同一连接上可以再次导入。
    const goodCsv = ['id,name', ...ids.map((id) => `${id},row-${id}`)].join('\n') + '\n';
    const result = await importCsv(env.store, env.manager, env.config as any, conn.id, { table: 'import_items', csv: goodCsv, hasHeader: true });
    assert.equal(result.inserted, 249);
    assert.equal(readCount(dbPath), 249);
  } finally {
    await env.cleanup();
  }
});

test('importCsv：250 行跨两批全部成功，inserted 为各批之和', async () => {
  const env = setup();
  try {
    const dbPath = join(env.dir, 'import-ok.db');
    seedDatabase(dbPath, 'CREATE TABLE import_items (id INTEGER PRIMARY KEY, name TEXT)');
    const conn = env.store.createConnection({ name: 'import ok', engine: 'sqlite', database: dbPath });
    const csv = ['id,name', ...Array.from({ length: 250 }, (_, i) => `${i + 1},row-${i + 1}`)].join('\n') + '\n';
    const result = await importCsv(env.store, env.manager, env.config as any, conn.id, { table: 'import_items', csv, hasHeader: true });
    assert.equal(result.inserted, 250);
    assert.equal(result.skipped, 0);
    assert.deepEqual(result.errors, []);
    assert.equal(readCount(dbPath), 250);
  } finally {
    await env.cleanup();
  }
});

test('importCsv：不支持事务的引擎拒绝写入，不出提示已回滚', async () => {
  const store = {
    getConnection: () => ({ id: 'c1', engine: 'duckdb', database: 'main', readonly: false }),
  };
  const manager = {
    findTable: async () => ({ table: { name: 'items', columns: [{ name: 'name', type: 'TEXT' }] } }),
  };
  await assert.rejects(
    () => importCsv(store as any, manager as any, {} as any, 'c1', { table: 'items', csv: 'name\na\n', hasHeader: true }),
    (err: any) => {
      assert.equal(err.code, 'IMPORT_ATOMIC_UNSUPPORTED');
      assert.doesNotMatch(err.message, /已回滚/);
      return true;
    },
  );
});

function fakeImportManager(options: { runError?: Error; rollbackError?: Error; commitError?: Error }) {
  const calls: string[] = [];
  const manager = {
    rawDriver: async () => ({
      beginTransaction: async () => {},
      runInTransaction: async () => ({ rowCount: 0 }),
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
    }),
    findTable: async () => ({ table: { name: 'items', columns: [{ name: 'id', type: 'BIGINT' }] } }),
    beginTransaction: async () => {
      calls.push('begin');
    },
    runParams: async () => {
      calls.push('run');
      if (options.runError) throw options.runError;
      return { affected: 1 };
    },
    commitTransaction: async () => {
      calls.push('commit');
      if (options.commitError) throw options.commitError;
    },
    rollbackTransaction: async () => {
      calls.push('rollback');
      if (options.rollbackError) throw options.rollbackError;
    },
  };
  const store = { getConnection: () => ({ id: 'c1', engine: 'sqlite', database: 'main', readonly: false }) };
  return { manager, store, calls };
}

test('importCsv：回滚失败不得声称已回滚，要提示数据可能部分写入', async () => {
  const { manager, store, calls } = fakeImportManager({ runError: new Error('boom'), rollbackError: new Error('rollback broke') });
  await assert.rejects(
    () => importCsv(store as any, manager as any, {} as any, 'c1', { table: 'items', csv: 'id\n1\n', hasHeader: true }),
    (err: any) => {
      assert.equal(err.code, 'IMPORT_FAILED');
      assert.match(err.message, /回滚也失败/);
      assert.match(err.message, /可能已部分写入/);
      assert.doesNotMatch(err.message, /已回滚/);
      return true;
    },
  );
  assert.deepEqual(calls, ['begin', 'run', 'rollback']);
});

test('importCsv：COMMIT 失败时结果未确认，不声称未写入任何行', async () => {
  const { manager, store, calls } = fakeImportManager({ commitError: new Error('connection lost at commit') });
  await assert.rejects(
    () => importCsv(store as any, manager as any, {} as any, 'c1', { table: 'items', csv: 'id\n1\n', hasHeader: true }),
    (err: any) => {
      assert.equal(err.code, 'IMPORT_COMMIT_UNKNOWN');
      assert.match(err.message, /结果未确认/);
      assert.doesNotMatch(err.message, /已回滚/);
      assert.doesNotMatch(err.message, /未写入任何行/);
      return true;
    },
  );
  assert.deepEqual(calls, ['begin', 'run', 'commit', 'rollback']);
});

test('importCsv：begin 失败时尚未执行任何 INSERT，文案不得声称已回滚', async () => {
  const { manager, store, calls } = fakeImportManager({});
  (manager as any).beginTransaction = async () => {
    calls.push('begin');
    throw new Error('cannot start transaction');
  };
  await assert.rejects(
    () => importCsv(store as any, manager as any, {} as any, 'c1', { table: 'items', csv: 'id\n1\n', hasHeader: true }),
    (err: any) => {
      assert.equal(err.code, 'IMPORT_FAILED');
      assert.match(err.message, /事务未能开始/);
      assert.match(err.message, /未执行任何 INSERT/);
      assert.doesNotMatch(err.message, /已回滚/);
      return true;
    },
  );
  assert.deepEqual(calls, ['begin']);
});

test('importCsv：写入失败且回滚成功才说已回滚', async () => {
  const { manager, store, calls } = fakeImportManager({ runError: new Error('duplicate key') });
  await assert.rejects(
    () => importCsv(store as any, manager as any, {} as any, 'c1', { table: 'items', csv: 'id\n1\n', hasHeader: true }),
    (err: any) => {
      assert.equal(err.code, 'IMPORT_FAILED');
      assert.match(err.message, /已回滚/);
      assert.match(err.message, /duplicate key/);
      return true;
    },
  );
  assert.deepEqual(calls, ['begin', 'run', 'rollback']);
});

test('importCsv：BIGINT 超安全整数经 coerce 保持原串，SQLite 中存的 9007199254740993 不错位', async () => {
  const env = setup();
  try {
    const dbPath = join(env.dir, 'import-bigint.db');
    seedDatabase(dbPath, 'CREATE TABLE import_items (id BIGINT PRIMARY KEY, name TEXT)');
    const conn = env.store.createConnection({ name: 'import bigint', engine: 'sqlite', database: dbPath });
    const csv = 'id,name\n9007199254740992,lower\n9007199254740993,higher\n';
    const result = await importCsv(env.store, env.manager, env.config as any, conn.id, { table: 'import_items', csv, hasHeader: true });
    assert.equal(result.inserted, 2);
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare('SELECT CAST(id AS TEXT) AS id, name FROM import_items ORDER BY id').all() as Array<{ id: string; name: string }>;
    db.close();
    assert.deepEqual(rows.map((r) => r.id), ['9007199254740992', '9007199254740993']);
    assert.deepEqual(rows.map((r) => r.name), ['lower', 'higher']);
  } finally {
    await env.cleanup();
  }
});

test('coerceValue 返回的 BIGINT 原串在 SQLite WHERE 中命中准确行（不误改相邻行）', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE t (id BIGINT PRIMARY KEY, name TEXT); INSERT INTO t VALUES (9007199254740992, \'lower\'), (9007199254740993, \'higher\');');
  const key = coerceValue('9007199254740993', 'BIGINT');
  assert.equal(typeof key, 'string');
  const row = db.prepare('SELECT name FROM t WHERE id = ?').get(key as any) as { name: string } | undefined;
  assert.equal(row?.name, 'higher');
  db.close();
});
