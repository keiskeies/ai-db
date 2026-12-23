import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AgentContextBundle, ColumnInfo, ConnectionConfig, DatabaseSchema, TableInfo } from '@aidb/core';
import {
  composeDatabaseBrief,
  contextFilters,
  filterSchemasForContext,
  loadBrief,
  mentionsDisabled,
  scrubMarkdown,
  type BriefInput,
} from '../src/features/databaseBrief';

const connection: ConnectionConfig = {
  id: 'conn-ctx',
  name: 'Demo MySQL',
  engine: 'mysql',
  color: 'cyan',
  environment: 'dev',
  groupName: '默认',
  host: '127.0.0.1',
  port: 3306,
  database: 'shop',
  readonly: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function column(name: string, type = 'text', extra: Partial<ColumnInfo> = {}): ColumnInfo {
  return { name, type, nullable: true, primaryKey: false, ...extra };
}

function table(name: string, opts: { columns?: any[]; fks?: any[]; rows?: number } = {}): TableInfo {
  return {
    name,
    type: 'table',
    rowEstimate: opts.rows ?? 100,
    columns: opts.columns ?? [column('id', 'int', { primaryKey: true, nullable: false }), column('name', 'varchar')],
    foreignKeys: opts.fks ?? [],
    indexes: [],
  };
}

function schema(): DatabaseSchema[] {
  return [{
    name: 'shop',
    tables: [
      table('users', { rows: 5000, columns: [column('id', 'int', { primaryKey: true }), column('email', 'varchar'), column('salary_cents', 'int')] }),
      table('orders', {
        rows: 120000,
        columns: [column('id', 'int', { primaryKey: true }), column('user_id', 'int'), column('status', 'varchar'), column('secret_note', 'varchar')],
        fks: [{ columns: ['user_id'], refTable: 'users', refColumns: ['id'] }],
      }),
      table('payments', { rows: 1000, columns: [column('id', 'int', { primaryKey: true }), column('amount_cents', 'int')] }),
    ],
  }];
}

function bundle(overrides: Partial<AgentContextBundle> = {}): AgentContextBundle {
  return {
    connectionId: connection.id,
    database: 'shop',
    disabledTables: [],
    disabledColumns: {},
    tableMeta: {},
    columnMeta: {},
    relations: [],
    ...overrides,
  };
}

function input(overrides: Partial<BriefInput> = {}): BriefInput {
  return { connection, schemas: schema(), home: 'C:\\aidb-home', requestedPath: 'C:\\project\\.aidb', ...overrides };
}

test('contextFilters normalizes schema-qualified names and returns undefined without disables', () => {
  assert.equal(contextFilters(undefined), undefined);
  assert.equal(contextFilters(bundle()), undefined);
  const filters = contextFilters(bundle({ disabledTables: ['public.payments'], disabledColumns: { 'shop.orders': ['SECRET_NOTE'] } }));
  assert.ok(filters);
  assert.equal(filters!.tables.has('payments'), true);
  assert.equal(filters!.columns.get('orders')?.has('secret_note'), true);
  assert.equal(mentionsDisabled('SELECT secret_note FROM orders', filters), true);
  assert.equal(mentionsDisabled('SELECT status FROM orders', filters), false);
});

test('filterSchemasForContext returns the same reference without disables and strips table/column/FK/index', () => {
  const schemas = schema();
  assert.equal(filterSchemasForContext(schemas, undefined), schemas);
  assert.equal(filterSchemasForContext(schemas, bundle()), schemas);
  schemas[0].tables[0].indexes = [{ name: 'idx_salary', columns: ['salary_cents'], unique: false }];
  schemas[0].tables[1].indexes = [{ name: 'idx_status', columns: ['status'], unique: false }];
  const filtered = filterSchemasForContext(schemas, bundle({
    disabledTables: ['payments'],
    disabledColumns: { orders: ['secret_note'], users: ['salary_cents'] },
  }));
  const names = filtered[0].tables.map((item) => item.name);
  assert.deepEqual(names, ['users', 'orders']);
  assert.equal(filtered[0].tables[0].columns!.some((c) => c.name === 'salary_cents'), false);
  assert.equal(filtered[0].tables[0].indexes, undefined);
  assert.equal(filtered[0].tables[1].columns!.some((c) => c.name === 'secret_note'), false);
  // 原始 schema 未被就地修改
  assert.equal(schemas[0].tables.length, 3);
});

test('composeDatabaseBrief excludes disabled tables/columns but keeps counts only', async () => {
  const result = await composeDatabaseBrief(input({
    bundle: bundle({ disabledTables: ['payments'], disabledColumns: { orders: ['secret_note'] } }),
  }));
  assert.doesNotMatch(result.markdown, /payments/);
  assert.doesNotMatch(result.markdown, /secret_note/);
  assert.match(result.markdown, /2 张表、2 个列已被用户在 Agent 上下文中禁用|另有 1 张表、1 个列已被用户在 Agent 上下文中禁用/);
  assert.equal(result.stats.tableNames.includes('payments'), false);
  assert.equal(result.stats.tableNames.length, 2);
  assert.equal(result.stats.tables, 2);
  // 每个 auto 段落的 hash 仍然与正文一致
  const blocks = [...result.markdown.matchAll(/<!-- aidb:auto:([a-z-]+) hash=([a-f0-9]+) -->([\s\S]*?)<!-- \/aidb:auto:\1 -->/g)];
  assert.ok(blocks.length >= 8);
  for (const [, name, stored, body] of blocks) {
    const actual = createHash('sha256').update(body.trim()).digest('hex').slice(0, 12);
    assert.equal(actual, stored, name + ' hash mismatch');
  }
});

test('compose output is byte-identical without any disables', async () => {
  const result = await composeDatabaseBrief(input());
  const plain = await composeDatabaseBrief(input({ bundle: bundle() }));
  const stripTimes = (text: string) => text.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>').replace(/hash=[a-f0-9]+/g, 'hash=<h>');
  assert.equal(stripTimes(plain.markdown), stripTimes(result.markdown));
});

test('loadBrief scrubs a previously generated brief using the current bundle', async () => {
  const generated = await composeDatabaseBrief(input());
  const scoped = bundle({ disabledTables: ['payments'], disabledColumns: { orders: ['secret_note'] } });
  const before = loadBrief(generated.markdown, generated.path, schema());
  const after = loadBrief(generated.markdown, generated.path, schema(), scoped);
  assert.equal(before.markdown, generated.markdown);
  assert.doesNotMatch(after.markdown, /payments/);
  assert.doesNotMatch(after.markdown, /secret_note/);
  assert.notEqual(after.digest, before.digest);
  assert.equal(after.inventory.includes('payments'), false);
  // 过滤后不再把禁用表报成 drift，避免 "STALE" 误报
  assert.equal(after.drift.added.includes('payments'), false);
  assert.equal(after.drift.removed.includes('payments'), false);
  assert.deepEqual(after.drift.added, []);
  assert.deepEqual(after.drift.removed, []);
  assert.deepEqual(after.drift.changed, []);
});

test('manual block markers survive scrubbing and manual block keeps remaining text', async () => {
  const generated = await composeDatabaseBrief(input());
  const withManual = generated.markdown.replace('上游系统：待补充', '上游系统：支付中台\n- 归档：payments 每日同步');
  const scoped = bundle({ disabledTables: ['payments'] });
  const out = scrubMarkdown(withManual, scoped);
  assert.doesNotMatch(out, /payments/);
  assert.match(out, /<!-- aidb:manual:dataflow -->/);
  assert.match(out, /<!-- \/aidb:manual:dataflow -->/);
  assert.match(out, /上游系统：支付中台/);
  // 再次 scrub 结果稳定（幂等）
  assert.equal(scrubMarkdown(out, scoped), out);
});

test('scrub removes disabled table from inventory, tiers frontmatter and auto core table heading', async () => {
  const generated = await composeDatabaseBrief(input());
  const scoped = bundle({ disabledTables: ['orders'] });
  const out = scrubMarkdown(generated.markdown, scoped);
  assert.doesNotMatch(out, /## 9\. 附录[\s\S]*`orders`/);
  const inventory = JSON.parse(/<!-- aidb:inventory\s*\n([\s\S]*?)\n-->/.exec(out)![1]);
  assert.equal('orders' in inventory.tables, false);
  assert.equal(inventory.tables.users !== undefined, true);
  const tiers = /^table_tiers: "(.*)"$/m.exec(out)?.[1];
  if (tiers) assert.doesNotMatch(tiers, /orders/);
  assert.doesNotMatch(out, /### `?orders`?/);
});

test('model annotations that mention disabled objects are dropped before entering the brief', async () => {
  const provider = {
    id: 'openai',
    label: 'Mock',
    async *stream() {
      yield {
        type: 'text',
        text: JSON.stringify({
          business: '电商库，payments 表示支付流水。',
          tables: [
            { table: 'orders', purpose: '订单主表', grain: '一行一单' },
            { table: 'orders', purpose: '订单', notes: 'secret_note 存内部备注' },
          ],
          joins: [],
          metrics: [{ name: 'GMV', definition: '订单金额', sql: 'SELECT SUM(secret_note) FROM orders' }],
          recipes: [{ question: '看支付', sql: 'SELECT * FROM payments' }],
          pitfalls: ['payments 已归档'],
          performance: [],
        }),
      };
      yield { type: 'text', text: JSON.stringify({}).slice(0, 0) };
      yield { type: 'done', stopReason: 'end_turn' };
    },
  };
  const result = await composeDatabaseBrief(input({ provider: provider as any, bundle: bundle({ disabledTables: ['payments'], disabledColumns: { orders: ['secret_note'] } }) }));
  assert.equal(result.stats.annotations, 'model');
  assert.doesNotMatch(result.markdown, /payments/);
  assert.doesNotMatch(result.markdown, /secret_note/);
});
