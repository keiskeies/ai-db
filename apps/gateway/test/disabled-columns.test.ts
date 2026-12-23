import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import {
  disabledColumnTouched,
  disabledTablesTouched,
  refreshDashboardCards,
} from '../src/features/dashboards';
import { previewDashboardSql } from '../src/features/dashboardCompose';
import { runBenchRead } from '../src/features/accuracyBench';

function fakeManager(onQuery?: (sql: string) => void): ConnectionManager {
  return {
    schema: async () => [],
    query: async (_connectionId: string, sql: string) => {
      onQuery?.(sql);
      return {
        sets: [{ columns: [{ name: 'cnt', type: 'integer' }], rows: [[1]], rowCount: 1, durationMs: 1, statement: sql }],
        messages: [],
        durationMs: 1,
      };
    },
  } as unknown as ConnectionManager;
}

function withStore(fn: (store: Store, dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-dcol-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  return Promise.resolve()
    .then(() => fn(store, dir))
    .finally(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
}

test('disabled column detection covers qualified column references only', () => {
  const sets = { orders: ['salary'] };
  assert.deepEqual(disabledColumnTouched('SELECT o.salary FROM orders o', sets), { table: 'orders', column: 'salary' });
  assert.deepEqual(disabledColumnTouched('SELECT "o"."salary" FROM orders o', sets), { table: 'orders', column: 'salary' });
  assert.deepEqual(disabledColumnTouched('SELECT orders.salary FROM orders', sets), { table: 'orders', column: 'salary' });
  assert.deepEqual(disabledColumnTouched('SELECT o.salary FROM orders AS o WHERE o.id > 0', sets), { table: 'orders', column: 'salary' });
  assert.deepEqual(disabledColumnTouched('SELECT x.salary FROM shop.orders x JOIN users u ON x.user_id = u.id', sets), { table: 'orders', column: 'salary' });
  assert.equal(disabledColumnTouched('SELECT x.salary FROM other_table x', sets), undefined, '别名映射到别的表不能误伤');
  assert.equal(disabledColumnTouched('SELECT o.salary FROM users o', sets), undefined, '同名别名指向未禁用列的表不拦');
  assert.deepEqual(disabledColumnTouched('SELECT x.salary FROM users u, orders x', sets), { table: 'orders', column: 'salary' });
  assert.deepEqual(disabledColumnTouched('SELECT o.salary FROM orders o JOIN users u ON o.user_id = u.id WHERE u.active = 1', sets), { table: 'orders', column: 'salary' });
  assert.equal(disabledColumnTouched('SELECT t.salary FROM (SELECT salary FROM orders) t', sets), undefined, '派生表别名不映射到基表，此层不识别');
  assert.deepEqual(disabledColumnTouched('SELECT o.salary FROM orders o WHERE id IN (SELECT id FROM users)', sets), { table: 'orders', column: 'salary' });
  assert.equal(disabledColumnTouched("SELECT 'o.salary' AS x FROM orders", sets), undefined, '字符串字面量不算列引用');
  assert.equal(disabledColumnTouched('SELECT salary FROM orders', sets), undefined, '裸列名不在此层识别范围');
  assert.equal(disabledColumnTouched('SELECT o.status FROM orders o', sets), undefined);
  assert.equal(disabledColumnTouched('SELECT o.salary FROM orders o', {}), undefined);
  assert.deepEqual(disabledTablesTouched('SELECT * FROM orders', ['orders']), ['orders']);
});

test('dashboard refresh rejects a card touching a column disabled after it was saved', async () => {
  await withStore(async (store, dir) => {
    const conn = store.createConnection({ name: 'Demo', engine: 'sqlite', database: join(dir, 'demo.sqlite') });
    store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
    const card = store.insertDashboardCard({
      connectionId: conn.id,
      database: conn.database,
      title: '薪资',
      sql: 'SELECT o.salary AS pay, count(*) AS cnt FROM orders o GROUP BY o.salary',
      chartType: 'bar',
      source: 'manual',
    });
    let called = false;
    const results = await refreshDashboardCards({
      store,
      manager: fakeManager(() => (called = true)),
      settings: store.getSettings(),
      cards: [card],
    });
    assert.equal(called, false, '命中禁用列的卡片不能到达数据库');
    assert.equal(results[0]?.status, 'error');
    assert.match(String(results[0]?.error), /列 orders\.salary 已在 Agent 上下文中禁用/);
    const stored = store.listDashboardCards(conn.id, conn.database)[0];
    assert.equal(stored?.lastStatus, 'error');
    assert.match(String(stored?.lastError), /禁用/);
  });
});

test('dashboard refresh still runs cards whose SQL only mentions the removed column in a literal', async () => {
  await withStore(async (store, dir) => {
    const conn = store.createConnection({ name: 'Demo', engine: 'sqlite', database: join(dir, 'demo.sqlite') });
    store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
    const card = store.insertDashboardCard({
      connectionId: conn.id,
      database: conn.database,
      title: '计数',
      sql: "SELECT count(*) AS cnt, 'o.salary' AS label FROM orders",
      chartType: 'bar',
      source: 'manual',
    });
    let called = false;
    const results = await refreshDashboardCards({
      store,
      manager: fakeManager(() => (called = true)),
      settings: store.getSettings(),
      cards: [card],
    });
    assert.equal(called, true);
    assert.equal(results[0]?.status, 'ok');
  });
});

test('dashboard preview and accuracy bench share the disabled column gate', async () => {
  await withStore(async (store, dir) => {
    const conn = store.createConnection({ name: 'Demo', engine: 'sqlite', database: join(dir, 'demo.sqlite') });
    store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
    let called = false;
    const manager = fakeManager(() => (called = true));
    const sql = 'SELECT o.salary AS pay, count(*) AS cnt FROM orders o GROUP BY o.salary';
    const preview = await previewDashboardSql({ store, manager, connectionId: conn.id, database: conn.database, sql });
    assert.equal(called, false);
    assert.match(String(preview.error), /列 orders\.salary 已在 Agent 上下文中禁用/);
    const read = await runBenchRead({ store, manager, connectionId: conn.id, database: conn.database, sql });
    assert.equal(called, false);
    assert.match(String(read.error), /列 orders\.salary 已在 Agent 上下文中禁用/);
    // 参考 SQL 不在禁用列上：照常执行
    const ok = await runBenchRead({ store, manager, connectionId: conn.id, database: conn.database, sql: 'SELECT count(*) AS cnt FROM orders' });
    assert.equal(called, true);
    assert.equal(ok.error, undefined);
  });
});
