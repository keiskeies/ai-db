import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSelectTable, engineUsesSchema, quoteQualified, type DatabaseSchema, type Engine, type TableInfo } from '@aidb/core';
import { transferData, type TransferEvent, type TransferResult } from '../src/features/transfer';

// 多 schema 同名表的传输选择/寻址：源与目标都是 schema 引擎时，`orders` 裸名会命中
// public.orders 与 sales.orders 两张表，必须按 schema 分别读写；`sales.orders` 只命中一张，
// 且不能误写目标端 public 下的同名表。源无 schema 的引擎（SQLite）保持旧行为：目标回落到
// 该引擎的默认 schema（PostgreSQL 为 public）。全部使用假 manager/store，不触碰真实驱动。

interface QueryCall { id: string; sql: string; params?: unknown[] }

interface HarnessOptions {
  sourceEngine?: Engine;
  targetEngine?: Engine;
  sourceSchemas: DatabaseSchema[];
  targetSchemas: DatabaseSchema[];
  rows?: (schema: string | undefined, table: string) => unknown[][];
}

function table(name: string): TableInfo {
  return {
    name,
    type: 'table',
    columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: false }],
    indexes: [],
    foreignKeys: [],
  };
}

function group(name: string, names: string[]): DatabaseSchema {
  return { name, tables: names.map((name) => table(name)) };
}

function harness(opts: HarnessOptions) {
  const sourceEngine = opts.sourceEngine ?? 'postgresql';
  const targetEngine = opts.targetEngine ?? 'postgresql';
  const sourceSchemas = opts.sourceSchemas;
  let targetSchemas = opts.targetSchemas.map((entry) => ({ ...entry, tables: [...entry.tables] }));
  const calls: QueryCall[] = [];
  const events: TransferEvent[] = [];
  const stores: Array<{ id: string; engine: Engine }> = [
    { id: 'source', engine: sourceEngine },
    { id: 'target', engine: targetEngine },
  ];
  const store = {
    getConnection: (id: string) => {
      const known = stores.find((entry) => entry.id === id);
      return { id, name: id, engine: known?.engine ?? sourceEngine, database: id, readonly: false };
    },
    addHistory: () => undefined,
  };
  const sourceRefs = () => sourceSchemas.flatMap((entry) => entry.tables.map((item) => {
    const schema = engineUsesSchema(sourceEngine) ? item.schema ?? entry.name : undefined;
    return { schema, name: item.name, sql: buildSelectTable(sourceEngine, item.name, { schema }) };
  }));
  const empty = () => ({ sets: [], messages: [], durationMs: 0 });
  const manager = {
    schema: async (id: string) => (id === 'source' ? sourceSchemas : targetSchemas),
    rawDriver: async () => ({}),
    query: async (id: string, sql: string, options: any) => {
      calls.push({ id, sql });
      void options;
      if (id === 'source') {
        const ref = sourceRefs().find((entry) => entry.sql === sql);
        if (!ref) throw new Error('unexpected source sql: ' + sql);
        const rows = opts.rows?.(ref.schema, ref.name) ?? [[1]];
        return { sets: [{ columns: [{ name: 'id' }], rows, rowCount: rows.length, truncated: false }], messages: [], durationMs: 0 };
      }
      // 目标端 CREATE 后刷新 schema 必须能看到新建的表：按 CREATE 的限定名补进目标分组。
      const created = /^CREATE TABLE\s+"([^"]+)"\."([^"]+)"/.exec(sql);
      if (created) {
        const [, schema, name] = created;
        const found = targetSchemas.find((entry) => entry.name === schema);
        if (found) found.tables = [...found.tables, table(name)];
        else targetSchemas = [...targetSchemas, { name: schema, tables: [table(name)] }];
      }
      return empty();
    },
    runParams: async (id: string, sql: string, params: unknown[]) => {
      calls.push({ id, sql, params });
      return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 };
    },
  };
  const run = (extra: Record<string, unknown> = {}): Promise<TransferResult> => transferData(store as any, manager as any, {
    sourceId: 'source',
    targetId: 'target',
    mode: 'append',
    onEvent: (event: TransferEvent) => { events.push(event); },
    ...extra,
  } as any);
  const sourceSqls = () => calls.filter((call) => call.id === 'source').map((call) => call.sql);
  const targetSqls = () => calls.filter((call) => call.id !== 'source').map((call) => call.sql);
  return { calls, events, run, sourceSqls, targetSqls, targetSchemas: () => targetSchemas };
}

test('多 schema：schema.table 精确选择只读 sales.orders，并写入目标 sales.orders', async () => {
  const h = harness({
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    rows: (schema) => (schema === 'sales' ? [[7], [8]] : [[1]]),
  });
  const result = await h.run({ tables: ['sales.orders'] });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].schema, 'sales');
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].rows, 2);
  assert.deepEqual(h.sourceSqls(), ['SELECT * FROM "sales"."orders"']);
  const inserts = h.targetSqls().filter((sql) => sql.startsWith('INSERT INTO'));
  assert.equal(inserts.length, 1);
  assert.ok(inserts[0].includes('"sales"."orders"'), inserts[0]);
  assert.ok(!h.targetSqls().some((sql) => sql.includes('"public"."orders"')), '不能误写 public.orders');
  // 事件沿用裸名，schema 作为附加字段，旧客户端契约不变。
  const tableEvents = h.events.filter((event: any) => event.table === 'orders');
  assert.ok(tableEvents.length > 0);
  for (const event of tableEvents as any[]) assert.equal(event.schema, 'sales', JSON.stringify(event));
  assert.deepEqual((h.events[0] as any).tables, ['orders'], 'start 帧仍是裸表名列表');
});

test('多 schema：裸名 orders 命中两个 schema 的同名表，按 schema 分别读写', async () => {
  const h = harness({
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    rows: (schema) => (schema === 'sales' ? [[7]] : [[1], [2]]),
  });
  const result = await h.run({ tables: ['orders'] });
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.results.map((row) => `${row.schema}.${row.table}`).sort(), ['public.orders', 'sales.orders']);
  assert.deepEqual(result.results.map((row) => row.rows).sort(), [1, 2]);
  const selects = h.sourceSqls();
  assert.ok(selects.includes('SELECT * FROM "public"."orders"'));
  assert.ok(selects.includes('SELECT * FROM "sales"."orders"'));
  const inserts = h.targetSqls().filter((sql) => sql.startsWith('INSERT INTO'));
  assert.ok(inserts.some((sql) => sql.includes('"public"."orders"')));
  assert.ok(inserts.some((sql) => sql.includes('"sales"."orders"')));
});

test('多 schema：选择大小写不敏感的 sales.ORDERS 仍匹配 sales.orders', async () => {
  const h = harness({
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('public', ['orders']), group('sales', ['orders'])],
  });
  const result = await h.run({ tables: [' SALES.ORDERS '] });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].schema, 'sales');
});

test('多 schema：目标缺 sales.orders 时只在该 schema 建表，不落到 public', async () => {
  const h = harness({
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('public', ['orders'])],
  });
  const result = await h.run({ tables: ['sales.orders'] });
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].created, true);
  const ddl = h.targetSqls().find((sql) => sql.startsWith('CREATE TABLE')) ?? '';
  assert.ok(ddl.startsWith('CREATE TABLE "sales"."orders"'), ddl);
  const inserts = h.targetSqls().filter((sql) => sql.startsWith('INSERT INTO'));
  assert.equal(inserts.length, 1);
  assert.ok(inserts[0].includes('"sales"."orders"'));
  assert.ok(!h.targetSqls().some((sql) => sql.includes('"public"."orders"')), '不能把数据写进目标 public.orders');
});

test('多 schema：目标缺 sales.orders 且 createMissing=false 时报错，不写 public.orders', async () => {
  const h = harness({
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('public', ['orders'])],
  });
  const result = await h.run({ tables: ['sales.orders'], createMissing: false });
  assert.equal(result.results[0].status, 'error');
  assert.match(result.results[0].error ?? '', /目标缺少该表/);
  assert.equal(result.results[0].schema, 'sales');
  assert.ok(!h.targetSqls().some((sql) => sql.startsWith('CREATE TABLE')));
  assert.ok(!h.targetSqls().some((sql) => sql.startsWith('INSERT INTO')));
  assert.ok(!h.sourceSqls().length, '目标表未确认前不得先读源表');
});

test('SQLite→PostgreSQL：源无 schema 时回落到目标默认 public，既有表可直接写', async () => {
  const h = harness({
    sourceEngine: 'sqlite',
    targetEngine: 'postgresql',
    sourceSchemas: [group('main', ['orders'])],
    targetSchemas: [group('public', ['orders'])],
  });
  const result = await h.run({ tables: ['orders'] });
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].schema, undefined, 'SQLite 源没有 schema 语义');
  assert.deepEqual(h.sourceSqls(), ['SELECT * FROM "orders"']);
  const inserts = h.targetSqls().filter((sql) => sql.startsWith('INSERT INTO'));
  assert.equal(inserts.length, 1);
  assert.ok(inserts[0].includes('"public"."orders"'), inserts[0]);
  assert.ok(!h.targetSqls().some((sql) => sql.startsWith('CREATE TABLE')), '既有表不应建表');
});

test('PostgreSQL→SQLite：源 sales.orders 写入 SQLite 目标时不再带 schema 限定', async () => {
  const h = harness({
    sourceEngine: 'postgresql',
    targetEngine: 'sqlite',
    sourceSchemas: [group('public', ['orders']), group('sales', ['orders'])],
    targetSchemas: [group('main', ['orders'])],
  });
  const result = await h.run({ tables: ['sales.orders'] });
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].schema, 'sales');
  assert.deepEqual(h.sourceSqls(), ['SELECT * FROM "sales"."orders"']);
  const inserts = h.targetSqls().filter((sql) => sql.startsWith('INSERT INTO'));
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].startsWith('INSERT INTO "orders"'), true, inserts[0]);
  assert.equal(quoteQualified([undefined, 'orders'], 'sqlite'), '"orders"');
});
