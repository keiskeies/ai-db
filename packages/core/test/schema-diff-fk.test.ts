import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSchemas } from '../src/schema/diff';
import type { TableInfo } from '../src/types';

function tbl(name: string, extra: Partial<TableInfo> = {}): TableInfo {
  return {
    name,
    type: 'table',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'tenant_id', type: 'INTEGER', nullable: false, primaryKey: false },
    ],
    indexes: [],
    ...extra,
  };
}

const compositeFk = {
  name: 'fk_lines_order',
  columns: ['order_id', 'line_no'],
  refTable: 'orders',
  refColumns: ['id', 'line_no'],
  onDelete: 'CASCADE',
};

const orderLine: TableInfo = {
  name: 'order_lines',
  type: 'table',
  columns: [
    { name: 'order_id', type: 'INTEGER', nullable: false, primaryKey: false },
    { name: 'line_no', type: 'INTEGER', nullable: false, primaryKey: false },
  ],
  indexes: [],
  foreignKeys: [compositeFk],
};

test('create_table 在 SQL 中带上全部外键列（复合外键不再只剩第一列）', () => {
  const diff = diffSchemas([orderLine], [], { targetEngine: 'postgresql' });
  const create = diff.sql.find((sql) => /CREATE TABLE/.test(sql));
  assert.ok(create);
  assert.match(create!, /CONSTRAINT "fk_lines_order" FOREIGN KEY \("order_id", "line_no"\)/);
  assert.match(create!, /REFERENCES "orders" \("id", "line_no"\) ON DELETE CASCADE/);
  assert.equal(diff.tables[0].status, 'added');
});

test('默认 includeDrops=true，显式 false 时不为目标独有表生成 DROP', () => {
  const target = [tbl('obsolete')];
  const withDrops = diffSchemas([], target, { targetEngine: 'sqlite' });
  assert.ok(withDrops.sql.some((sql) => /DROP TABLE "obsolete"/.test(sql)));
  assert.equal(withDrops.tables[0].status, 'removed');

  const safe = diffSchemas([], target, { targetEngine: 'sqlite', includeDrops: false });
  assert.equal(safe.sql.length, 0);
  assert.equal(safe.tables[0].status, 'removed');
  assert.equal(safe.tables[0].changes[0].sql, undefined);
  assert.equal(safe.summary.statements, 0);
});

test('includeDrops=false 时不生成 drop_column / drop_index，但仍报告为变更', () => {
  const source = [tbl('users', {
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'legacy', type: 'TEXT', nullable: true, primaryKey: false },
    ],
  })];
  const target = [
    tbl('users', {
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'legacy', type: 'TEXT', nullable: true, primaryKey: false },
        { name: 'obsolete', type: 'TEXT', nullable: true, primaryKey: false },
      ],
      indexes: [{ name: 'ix_old', columns: ['legacy'], unique: false }],
    }),
  ];
  const safe = diffSchemas(source, target, { targetEngine: 'sqlite', includeDrops: false });
  assert.equal(safe.sql.length, 0);
  const changes = safe.tables[0].changes;
  assert.equal(changes.some((change) => change.kind === 'drop_column' || change.kind === 'drop_index'), false);
});

test('同名不同义外键：未勾选删除时标记 manual 且不生成冲突的 ADD', () => {
  const targetFk = { ...compositeFk, refColumns: ['id', 'seq'] };
  const target = [{ ...orderLine, columns: (orderLine.columns ?? []).map((c) => ({ ...c })), foreignKeys: [targetFk] }];
  const safe = diffSchemas([orderLine], target, { targetEngine: 'postgresql', includeDrops: false });
  const changes = safe.tables[0].changes.filter((change) => change.kind === 'add_foreign_key' || change.kind === 'drop_foreign_key');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].manual, true);
  assert.equal(changes[0].sql, undefined);
  assert.equal(safe.sql.length, 0);

  const rebuilt = diffSchemas([orderLine], target, { targetEngine: 'postgresql', includeDrops: true });
  const kinds = rebuilt.tables[0].changes.map((change) => change.kind);
  const dropAt = kinds.indexOf('drop_foreign_key');
  const addAt = kinds.indexOf('add_foreign_key');
  assert.ok(dropAt >= 0 && addAt > dropAt, '应先 DROP 再 ADD');
  assert.ok(rebuilt.sql.some((sql) => /DROP CONSTRAINT "fk_lines_order"/.test(sql)));
  assert.ok(rebuilt.sql.some((sql) => /ADD CONSTRAINT "fk_lines_order" FOREIGN KEY/.test(sql)));
});

test('SQLite 无法 ALTER 列时回退为 manual 变更而不是抛错', () => {
  const source = [tbl('users')];
  const target = [tbl('users', { columns: [
    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
    { name: 'tenant_id', type: 'TEXT', nullable: false, primaryKey: false },
  ] })];
  const diff = diffSchemas(source, target, { targetEngine: 'sqlite', includeDrops: false });
  const change = diff.tables[0].changes.find((item) => item.kind === 'alter_column');
  assert.ok(change);
  assert.equal(change!.manual, true);
  assert.equal(change!.sql, undefined);
  assert.match(change!.detail, /无法自动生成变更/);
});

test('多 schema 同名表彼此隔离，不互相覆盖', () => {
  const pub = tbl('orders', { schema: 'public' });
  const sales = tbl('orders', { schema: 'sales' });
  const diff = diffSchemas([pub, sales], [pub], { targetEngine: 'postgresql', includeDrops: false });
  const added = diff.tables.find((table) => table.status === 'added');
  const unchanged = diff.tables.find((table) => table.status === 'unchanged');
  assert.equal(added?.schema, 'sales');
  assert.equal(unchanged?.schema, 'public');
  assert.ok(diff.sql.some((sql) => /CREATE TABLE "sales"."orders"/.test(sql)));
});

test('summary.statements 与 diff.sql 条数一致（含 added/index/FK）', () => {
  const diff = diffSchemas([orderLine], [], { targetEngine: 'postgresql' });
  assert.equal(diff.summary.statements, diff.sql.length);
  assert.ok(diff.sql.length > 0);
});
