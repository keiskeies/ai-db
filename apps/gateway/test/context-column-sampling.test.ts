import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS } from '@aidb/core';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { ToolExecutor } from '../src/executor';
import { disabledColumnNamesFor, filterSampleRowsData } from '../src/agentContextGuard';

// audit-context P1-1：sample_rows / check_data_quality 必须尊重业务上下文禁用的列，
// 不能只在 inspect_schema / search_objects 的列表结果里剔除。

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-context-columns-'));
  const file = join(dir, 'data.db');
  const seed = new DatabaseSync(file);
  seed.exec('CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT, country TEXT)');
  seed.exec("INSERT INTO customers (id, name, email, country) VALUES (1, 'Ada', NULL, 'UK'), (2, 'Bob', 'bob@example.com', NULL), (3, 'Cy', 'cy@example.com', 'US')");
  seed.close();
  const store = new Store(join(dir, 'aidb.db'), 'secret');
  const config = {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 't', secret: 'secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  const executor = new ToolExecutor(store, manager, config, () => DEFAULT_SETTINGS);
  const conn = store.createConnection({ name: 'columns', engine: 'sqlite', database: file });
  const run = (name: string, args: Record<string, unknown>, disabledColumns?: Record<string, string[]>) =>
    executor.execute(
      { id: `call-${name}`, name, args: { connectionId: conn.id, ...args } },
      { sessionId: 'sess-1', connectionId: conn.id, database: conn.database, disabledColumns },
    );
  return {
    conn, executor, run,
    cleanup: async () => {
      await manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('sample_rows 的 SQL 分支在查询列清单里就剔除禁用列，行宽与列定义保持一致', async () => {
  const s = setup();
  try {
    const res = await s.run('sample_rows', { table: 'customers', limit: 10 }, { customers: ['email'] });
    assert.equal(res.ok, true, res.error?.message);
    const data = res.data as any;
    assert.deepEqual(data.columns.map((c: any) => c.name), ['id', 'name', 'country']);
    assert.ok(data.rows.length > 0);
    for (const row of data.rows) assert.equal(row.length, data.columns.length);
    assert.ok(!JSON.stringify(data).includes('bob@example.com'), '样例结果不能带出禁用列的取值');
    assert.match(res.summary, /读取 \d+ 行样例/);

    const free = await s.run('sample_rows', { table: 'customers', limit: 10 });
    assert.equal(free.ok, true, free.error?.message);
    assert.deepEqual((free.data as any).columns.map((c: any) => c.name), ['id', 'name', 'email', 'country']);
  } finally {
    await s.cleanup();
  }
});

test('sample_rows 支持 schema 限定的禁用列键名，并且完全禁用的表直接报错', async () => {
  const s = setup();
  try {
    const res = await s.run('sample_rows', { table: 'customers' }, { 'main.customers': ['EMAIL'] });
    assert.equal(res.ok, true, res.error?.message);
    assert.ok(!(res.data as any).columns.some((c: any) => c.name.toLowerCase() === 'email'));

    const blocked = await s.run('sample_rows', { table: 'customers' }, { customers: ['id', 'name', 'email', 'country'] });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error?.code, 'COLUMN_DISABLED');
  } finally {
    await s.cleanup();
  }
});

test('filterSampleRowsData 递归裁剪图/文档里的禁用属性且不修改入参', () => {
  const data = {
    resultKind: 'graph',
    columns: [{ name: 'n' }, { name: 'email' }],
    rows: [[{ _id: 'u1', email: 'ada@example.com', teams: [{ email: 'inner@example.com', name: 'core' }] }, 'ada@example.com']],
    graph: {
      nodes: [{ id: 'u1', labels: ['User'], properties: { name: 'Ada', email: 'ada@example.com' } }],
      edges: [{ id: 'e1', type: 'KNOWS', source: 'u1', target: 'u2', properties: { email: 'e@example.com', since: 2020 } }],
    },
  };
  const snapshot = JSON.stringify(data);
  const banned = disabledColumnNamesFor({ 'shop.customers': ['email'] }, 'customers');
  const out = filterSampleRowsData(data, banned);
  assert.equal(out.changed, true);
  const pruned = out.data as typeof data;
  assert.deepEqual(pruned.columns.map((c: any) => c.name), ['n']);
  assert.equal(pruned.rows[0].length, 1);
  assert.deepEqual(pruned.rows[0][0], { _id: 'u1', teams: [{ name: 'core' }] });
  assert.deepEqual(pruned.graph.nodes[0].properties, { name: 'Ada' });
  assert.deepEqual(pruned.graph.edges[0].properties, { since: 2020 });
  assert.equal(JSON.stringify(data), snapshot, '原结果对象必须保持不变');
  assert.equal(filterSampleRowsData(data, new Set()).changed, false);
});

test('check_data_quality 不统计、不提禁用列，也不在发现与建议 SQL 里出现', async () => {
  const s = setup();
  try {
    const before = await s.run('check_data_quality', { table: 'customers' });
    assert.equal(before.ok, true, before.error?.message);
    assert.ok((before.data as any).findings.some((f: any) => f.title.includes('email')), '未禁用时 email 的空值应被发现');

    const after = await s.run('check_data_quality', { table: 'customers' }, { customers: ['email'] });
    assert.equal(after.ok, true, after.error?.message);
    const data = after.data as any;
    assert.deepEqual(data.columnStats.map((c: any) => c.name), ['id', 'name', 'country']);
    assert.ok(!JSON.stringify(data).includes('email'), '结果里不能出现禁用列名');
    assert.ok(data.findings.some((f: any) => f.code === 'NULLS' && f.title.startsWith('country')), '其余列检查照常');

    const requested = await s.run('check_data_quality', { table: 'customers', columns: ['email'] }, { customers: ['email'] });
    assert.equal(requested.ok, false);
    assert.equal(requested.error?.code, 'COLUMN_DISABLED');
  } finally {
    await s.cleanup();
  }
});

test('check_data_quality 在禁用主键列后不再做重复主键聚合', async () => {
  const s = setup();
  try {
    const res = await s.run('check_data_quality', { table: 'customers', columns: ['name'] }, { customers: ['id'] });
    assert.equal(res.ok, true, res.error?.message);
    assert.deepEqual((res.data as any).duplicates, []);
  } finally {
    await s.cleanup();
  }
});
