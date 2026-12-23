import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, type QueryResult, type TableInfo } from '@aidb/core';
import type { GatewayConfig } from '../src/config';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { compareData } from '../src/features/compareData';
import { compareSchemas } from '../src/features/schemaCompare';
import { generateData } from '../src/features/generate';

function configFor(dir: string): GatewayConfig {
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  return {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 'test-token', secret: 'test-secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
}

function sqliteEnvironment() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-compare-gen-'));
  const config = configFor(dir);
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  return {
    dir, store, manager,
    cleanup: async () => { await manager.closeAll(); store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

function seed(path: string, sql: string): void {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}

function result(rows: unknown[][] = [], columns: Array<{ name: string }> = []): QueryResult {
  return { columns, rows, rowCount: rows.length, affected: 0, durationMs: 0 };
}

test('compareData 的 tables 过滤大小写不敏感，SQLite 行不带 schema', async () => {
  const env = sqliteEnvironment();
  const sourcePath = join(env.dir, 'source.db');
  const targetPath = join(env.dir, 'target.db');
  const ddl = 'CREATE TABLE Items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO Items VALUES (1, \'a\'); CREATE TABLE Orders (id INTEGER PRIMARY KEY); INSERT INTO Orders VALUES (1);';
  seed(sourcePath, ddl);
  seed(targetPath, ddl);
  const source = env.store.createConnection({ name: 'source', engine: 'sqlite', database: sourcePath });
  const target = env.store.createConnection({ name: 'target', engine: 'sqlite', database: targetPath });
  try {
    const compared = await compareData(env.store, env.manager, { sourceId: source.id, targetId: target.id, tables: ['  ITEMS '] });
    assert.equal(compared.rows.length, 1);
    assert.equal(compared.rows[0].table, 'Items');
    assert.equal('schema' in compared.rows[0], false, 'SQLite 的 main 分组不应出现在对比行中');
  } finally {
    await env.cleanup();
  }
});

test('compareData 尊重已取消的 signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const store = { getConnection: () => ({ id: 'source', name: 'source', engine: 'sqlite', database: 'x', readonly: false }) };
  const manager = { schema: async () => [] };
  await assert.rejects(
    () => compareData(store as any, manager as any, { sourceId: 'source', signal: controller.signal }),
    (err: any) => err?.code === 'ABORTED',
  );
});

async function compareMockNumeric(left: unknown, right: unknown, leftType: string, rightType: string): Promise<string> {
  const base = { name: 'value', nullable: true, primaryKey: false };
  const sourceTable: TableInfo = {
    name: 'items', type: 'table',
    columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }, { ...base, type: leftType }],
    indexes: [],
  };
  const targetTable: TableInfo = {
    ...sourceTable,
    columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }, { ...base, type: rightType }],
  };
  const store = { getConnection: (id: string) => ({ id, name: id, engine: id === 'source' ? 'postgresql' : 'sqlite', database: id, readonly: false }) };
  const driver = { beginTransaction: async () => undefined, runInTransaction: async () => result(), commitTransaction: async () => undefined, rollbackTransaction: async () => undefined };
  const manager = {
    schema: async (id: string) => [{ name: id === 'source' ? 'public' : 'main', tables: [id === 'source' ? sourceTable : targetTable] }],
    rawDriver: async () => driver,
    beginTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    query: async (id: string, sql: string) => {
      if (sql.startsWith('SET TRANSACTION')) return { sets: [], messages: [], durationMs: 0 };
      if (sql.includes('COUNT(*)')) return { sets: [result([[1]], [{ name: 'count' }])], messages: [], durationMs: 0 };
      const columns = (id === 'source' ? sourceTable : targetTable).columns!.map((column) => ({ name: column.name }));
      if (id === 'source' && sql.includes('ORDER BY')) return { sets: [result([[1, left]], columns)], messages: [], durationMs: 0 };
      if (id === 'target' && sql.includes('WHERE')) return { sets: [result([[1, right]], columns)], messages: [], durationMs: 0 };
      throw new Error(`unexpected compare query: ${id}: ${sql}`);
    },
  };
  const compared = await compareData(store as any, manager as any, { sourceId: 'source', targetId: 'target', tables: ['items'] });
  assert.equal(compared.rows[0].status === 'error', false, compared.rows[0].error);
  return compared.rows[0].status;
}

test('数值列跨驱动比较按精确十进制规范化，不丢大整数精度', async () => {
  assert.equal(await compareMockNumeric('9007199254740993', '9007199254740992', 'BIGINT', 'BIGINT'), 'different');
  assert.equal(await compareMockNumeric('001.500', 1.5, 'NUMERIC', 'NUMERIC'), 'same');
  assert.equal(await compareMockNumeric('1e3', 1000, 'NUMERIC', 'NUMERIC'), 'same');
  assert.equal(await compareMockNumeric('1', 1, 'TEXT', 'INTEGER'), 'different');
});

function table(name: string, schema: string | undefined, extra: Partial<TableInfo> = {}): TableInfo {
  return {
    name, type: 'table', schema,
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'name', type: 'TEXT', nullable: true, primaryKey: false },
    ],
    indexes: [],
    ...extra,
  };
}

function schemaEnv(sourceGroups: Array<{ name: string; tables: TableInfo[] }>, targetGroups: Array<{ name: string; tables: TableInfo[] }>) {
  const store = {
    getConnection: (id: string) => ({ id, name: id, engine: 'postgresql', database: id, readonly: false }),
  };
  const manager = { schema: async (id: string) => (id === 'source' ? sourceGroups : targetGroups) };
  return { store: store as any, manager: manager as any };
}

test('schemaCompare 按 schema 分组对比同名表，且 tables 支持 schema.table 过滤', async () => {
  const publicOrders = table('orders', 'public');
  const salesOrders = table('orders', 'sales');
  const env = schemaEnv(
    [{ name: 'public', tables: [publicOrders] }, { name: 'sales', tables: [salesOrders] }],
    [{ name: 'public', tables: [table('orders', 'public')] }],
  );
  const diff = await compareSchemas(env.store, env.manager, 'source', undefined, 'target', undefined, { includeDrops: false });
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.unchanged, 1);
  const added = diff.tables.find((item) => item.status === 'added')!;
  assert.equal(added.name, 'orders');
  assert.equal(added.schema, 'sales');
  assert.ok(diff.sql.some((sql) => /CREATE TABLE "sales"."orders"/.test(sql)));

  const filtered = await compareSchemas(env.store, env.manager, 'source', undefined, 'target', undefined, { tables: [' SALES.ORDERS '] });
  assert.equal(filtered.tables.length, 1);
  assert.equal(filtered.tables[0].schema, 'sales');
  assert.equal(filtered.sourceTables, 1);
});

test('schemaCompare 默认不生成 DROP，显式 includeDrops 才生成', async () => {
  const env = schemaEnv([], [{ name: 'public', tables: [table('legacy', 'public')] }]);
  const safe = await compareSchemas(env.store, env.manager, 'source', undefined, 'target', undefined, {});
  assert.equal(safe.sql.length, 0);
  assert.equal(safe.tables[0].status, 'removed');
  assert.equal(safe.tables[0].changes[0].sql, undefined);

  const droppy = await compareSchemas(env.store, env.manager, 'source', undefined, 'target', undefined, { includeDrops: true });
  assert.ok(droppy.sql.some((sql) => /DROP TABLE "public"."legacy"/.test(sql)));
});

interface GenerateHarnessOptions {
  table: TableInfo;
  otherTables?: TableInfo[];
  queryRows?: unknown[][];
}

function generateHarness(opts: GenerateHarnessOptions) {
  const conn = { id: 'conn', name: 'conn', engine: 'postgresql' as const, database: 'db', readonly: false };
  const store = { getConnection: () => conn };
  const writes: unknown[][] = [];
  const manager = {
    findTable: async () => ({ table: opts.table, schema: { name: 'public', tables: opts.otherTables ?? [] } }),
    schema: async () => [{ name: 'public', tables: opts.otherTables ?? [] }],
    query: async () => ({ sets: [result(opts.queryRows ?? [])], messages: [], durationMs: 0 }),
    runParams: async (_id: string, _sql: string, params: unknown[]) => { writes.push(params); return result(); },
  };
  return { store: store as any, manager: manager as any, writes };
}

test('generateData 复合外键按完整列组合取值，而不是首列随机', async () => {
  const lines: TableInfo = {
    name: 'order_lines', type: 'table', schema: 'public',
    columns: [
      { name: 'order_id', type: 'INTEGER', nullable: false, primaryKey: false },
      { name: 'region', type: 'TEXT', nullable: false, primaryKey: false },
    ],
    indexes: [],
    foreignKeys: [{ name: 'fk_lines_order', columns: ['order_id', 'region'], refTable: 'orders', refColumns: ['id', 'region'], refSchema: 'public' }],
  };
  const orders: TableInfo = {
    name: 'orders', type: 'table', schema: 'public',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'region', type: 'TEXT', nullable: false, primaryKey: false },
    ],
    indexes: [],
  };
  const h = generateHarness({ table: lines, otherTables: [orders], queryRows: [[1, 'eu'], [2, 'us']] });
  const generated = await generateData(h.store, h.manager, { connectionId: 'conn', table: 'order_lines', rows: 12 });
  assert.deepEqual(generated.columns, ['order_id', 'region']);
  assert.ok(h.writes.length > 0);
  const tuples = (h.writes.flat() as unknown[]).reduce<unknown[][]>((acc, _value, index, all) => {
    if (index % 2 === 0) acc.push(all.slice(index, index + 2));
    return acc;
  }, []);
  assert.equal(tuples.length, 12);
  for (const tuple of tuples) {
    assert.ok(tuple[0] === 1 && tuple[1] === 'eu' || tuple[0] === 2 && tuple[1] === 'us', `非法组合：${JSON.stringify(tuple)}`);
  }
});

test('generateData 跳过生成列（generated）', async () => {
  const target: TableInfo = {
    name: 'users', type: 'table', schema: 'public',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, autoIncrement: true },
      { name: 'first_name', type: 'TEXT', nullable: true, primaryKey: false },
      { name: 'full_name', type: 'TEXT', nullable: true, primaryKey: false, generated: 'stored' },
    ],
    indexes: [],
  };
  const h = generateHarness({ table: target });
  const generated = await generateData(h.store, h.manager, { connectionId: 'conn', table: 'users', rows: 3, dryRun: true });
  assert.deepEqual(generated.columns, ['first_name']);
  assert.match(generated.sqlPreview, /INSERT INTO "public"."users" \("first_name"\)/);
});

test('generateData 唯一列按行号重排去重，tinyint 值不越界', async () => {
  const target: TableInfo = {
    name: 'metrics', type: 'table', schema: 'public',
    columns: [
      { name: 'status', type: 'TEXT', nullable: false, primaryKey: false },
      { name: 'age', type: 'TINYINT', nullable: false, primaryKey: false },
      { name: 'level', type: 'TINYINT', nullable: false, primaryKey: false },
    ],
    indexes: [{ name: 'ux_metrics_status', columns: ['status'], unique: true }],
  };
  const h = generateHarness({ table: target });
  const generated = await generateData(h.store, h.manager, { connectionId: 'conn', table: 'metrics', rows: 20 });
  const flat = h.writes.flat() as unknown[];
  const rows: unknown[][] = [];
  for (let i = 0; i < flat.length; i += 3) rows.push(flat.slice(i, i + 3));
  assert.equal(rows.length, 20);
  assert.equal(new Set(rows.map((row) => row[0])).size, 20, 'status 唯一列必须两两不同');
  assert.deepEqual([...generated.columns], ['status', 'age', 'level']);
  for (const row of rows) {
    const age = Number(row[1]);
    const level = Number(row[2]);
    assert.ok(age >= 1 && age <= 99, `age 列应落在合理小范围：${age}`);
    assert.ok(level >= 1 && level <= 127, `tinyint 越界：${level}`);
  }
});

test('generateData 唯一布尔列无法生成足够多的不同值时报 400', async () => {
  const target: TableInfo = {
    name: 'flags', type: 'table', schema: 'public',
    columns: [{ name: 'flag', type: 'BOOLEAN', nullable: false, primaryKey: false }],
    indexes: [{ name: 'ux_flags_flag', columns: ['flag'], unique: true }],
  };
  const h = generateHarness({ table: target });
  await assert.rejects(
    () => generateData(h.store, h.manager, { connectionId: 'conn', table: 'flags', rows: 3, dryRun: true }),
    (err: any) => err?.code === 'GENERATE_UNIQUE_CONFLICT' && err?.status === 400,
  );
});

test('generateData 外键引用的表不存在时给出 warning 而不是静默随机', async () => {
  const target: TableInfo = {
    name: 'order_lines', type: 'table', schema: 'public',
    columns: [
      { name: 'order_id', type: 'INTEGER', nullable: false, primaryKey: false },
      { name: 'note', type: 'TEXT', nullable: true, primaryKey: false },
    ],
    indexes: [],
    foreignKeys: [{ name: 'fk_missing', columns: ['order_id'], refTable: 'missing_orders', refColumns: ['id'], refSchema: 'public' }],
  };
  const h = generateHarness({ table: target, otherTables: [] });
  const generated = await generateData(h.store, h.manager, { connectionId: 'conn', table: 'order_lines', rows: 2, dryRun: true });
  assert.ok(generated.warnings && generated.warnings.some((warning) => warning.includes('missing_orders')));
});
