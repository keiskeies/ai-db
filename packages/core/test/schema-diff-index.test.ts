import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSchemas } from '../src/schema/diff';
import { buildCreateIndex } from '../src/sql/ddl';
import type { IndexInfo, TableInfo } from '../src/types';

function table(name: string, indexes: IndexInfo[] = []): TableInfo {
  return {
    name,
    type: 'table',
    columns: [
      { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
      { name: 'status', type: 'VARCHAR(20)', nullable: true, primaryKey: false },
    ],
    indexes,
  };
}

const ixStatus = (method?: string, unique = false): IndexInfo => ({ name: 'ix_status', columns: ['status'], unique, method });

test('MySQL BTREE 索引对 PostgreSQL 无 method 的同索引不产生假差异', () => {
  const diff = diffSchemas([table('orders', [ixStatus('BTREE')])], [table('orders', [ixStatus()])], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(diff.tables[0].status, 'unchanged');
  assert.equal(diff.tables[0].changes.length, 0);
  assert.equal(diff.sql.length, 0);
  assert.ok(!diff.sql.some((sql) => /USING BTREE/i.test(sql)));
});

test('MySQL BTREE 索引对 SQLite 无 method 的同索引不产生假差异', () => {
  const diff = diffSchemas([table('orders', [ixStatus('BTREE')])], [table('orders', [ixStatus()])], {
    targetEngine: 'sqlite',
    sourceEngine: 'mysql',
  });
  assert.equal(diff.tables[0].status, 'unchanged');
  assert.equal(diff.sql.length, 0);
});

test('只有一侧有 method 时不比较 method（目标多出 method 也不算差异）', () => {
  const diff = diffSchemas([table('orders', [ixStatus()])], [table('orders', [ixStatus('BTREE')])], {
    targetEngine: 'sqlite',
  });
  assert.equal(diff.tables[0].status, 'unchanged');
  assert.equal(diff.sql.length, 0);
});

test('两侧都有 method 时：相同（大小写不敏感）视为一致，不同才生成变更', () => {
  const same = diffSchemas([table('orders', [ixStatus('hash')])], [table('orders', [ixStatus('HASH')])], { targetEngine: 'postgresql' });
  assert.equal(same.tables[0].status, 'unchanged');

  const changed = diffSchemas([table('orders', [ixStatus('HASH')])], [table('orders', [ixStatus('BTREE')])], {
    targetEngine: 'postgresql',
    targetSchema: 'public',
  });
  const changes = changed.tables[0].changes;
  assert.deepEqual(changes.map((change) => change.kind), ['drop_index', 'add_index']);
  assert.equal(changed.sql[0], 'DROP INDEX "public"."ix_status"');
  assert.equal(changed.sql[1], 'CREATE INDEX "ix_status" USING HASH ON "public"."orders" ("status")');
});

test('method 不同且未勾选包含删除时只给手工提示，不生成必然冲突的 ADD', () => {
  const diff = diffSchemas([table('orders', [ixStatus('HASH')])], [table('orders', [ixStatus('BTREE')])], {
    targetEngine: 'postgresql',
    targetSchema: 'public',
    includeDrops: false,
  });
  assert.equal(diff.tables[0].status, 'changed');
  const changes = diff.tables[0].changes;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, 'add_index');
  assert.equal(changes[0].manual, true);
  assert.equal(changes[0].sql, undefined);
  assert.match(changes[0].detail, /同名索引 ix_status 定义与目标不同/);
  assert.equal(diff.sql.length, 0);
  assert.equal(diff.summary.statements, 0);
});

test('MySQL BTREE 新增索引输出到 PostgreSQL 时省略默认 USING BTREE，HASH 保留', () => {
  const btree = diffSchemas([table('orders', [ixStatus('BTREE')])], [table('orders', [])], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(btree.sql.length, 1);
  assert.equal(btree.sql[0], 'CREATE INDEX "ix_status" ON "public"."orders" ("status")');
  assert.ok(!/USING BTREE/i.test(btree.sql[0]));

  const hash = diffSchemas([table('orders', [ixStatus('HASH')])], [table('orders', [])], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(hash.sql[0], 'CREATE INDEX "ix_status" USING HASH ON "public"."orders" ("status")');
});

test('MySQL FULLTEXT 索引到 PostgreSQL 降级为手工项，不炸掉整个对比', () => {
  const diff = diffSchemas([table('orders', [ixStatus('FULLTEXT')])], [table('orders', [])], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(diff.tables[0].status, 'changed');
  const change = diff.tables[0].changes[0];
  assert.equal(change.kind, 'add_index');
  assert.equal(change.manual, true);
  assert.equal(change.sql, undefined);
  assert.match(change.detail, /需手工新增索引 ix_status/);
  assert.match(change.detail, /PostgreSQL 不支持 MySQL 的 FULLTEXT 索引/);
  assert.equal(diff.sql.length, 0);
});

test('新增表里的 MySQL BTREE 索引按 PostgreSQL 归一（不输出 USING BTREE）', () => {
  const diff = diffSchemas([table('orders', [ixStatus('BTREE')])], [], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.tables[0].status, 'added');
  assert.ok(diff.sql.some((sql) => /CREATE TABLE "public"\."orders"/.test(sql)));
  assert.ok(diff.sql.some((sql) => /CREATE INDEX "ix_status" ON "public"\."orders"/.test(sql)));
  assert.ok(!diff.sql.some((sql) => /USING BTREE/i.test(sql)));
});

test('新增表遇到目标方言不支持的索引方法：建表仍然生成，该索引单独给手工项', () => {
  const diff = diffSchemas([table('orders', [ixStatus('FULLTEXT')])], [], {
    targetEngine: 'postgresql',
    sourceEngine: 'mysql',
    targetSchema: 'public',
  });
  assert.equal(diff.tables[0].status, 'added');
  assert.equal(diff.tables[0].changes[0].kind, 'create_table');
  assert.equal(diff.tables[0].changes[0].manual, undefined);
  assert.match(diff.tables[0].changes[0].sql ?? '', /CREATE TABLE/);
  const manual = diff.tables[0].changes[1];
  assert.equal(manual.kind, 'add_index');
  assert.equal(manual.manual, true);
  assert.equal(manual.sql, undefined);
  assert.ok(diff.sql.length >= 1);
  assert.ok(!diff.sql.some((sql) => /FULLTEXT/.test(sql)));
});

test('SQLite 目标忽略索引方法：只比较列与唯一性', () => {
  const diff = diffSchemas([table('orders', [ixStatus('HASH')])], [table('orders', [])], {
    targetEngine: 'sqlite',
    sourceEngine: 'mysql',
  });
  assert.equal(diff.sql.length, 1);
  assert.equal(diff.sql[0], 'CREATE INDEX "ix_status" ON "orders" ("status")');
});

test('includeDrops=false 时目标独有索引不生成 DROP（保持原行为）', () => {
  const diff = diffSchemas([table('orders', [])], [table('orders', [ixStatus()])], {
    targetEngine: 'sqlite',
    includeDrops: false,
  });
  assert.equal(diff.tables[0].changes.some((change) => change.kind === 'drop_index'), false);
  assert.equal(diff.sql.length, 0);
  assert.equal(diff.summary.statements, 0);
});

test('buildCreateIndex 缺省仍按历史输出 USING BTREE；传 sourceEngine=mysql 才归一默认方法', () => {
  const idx = { name: 'ix_status', columns: ['status'], unique: false, method: 'BTREE' };
  assert.equal(buildCreateIndex('postgresql', 'orders', idx, 'public'), 'CREATE INDEX "ix_status" USING BTREE ON "public"."orders" ("status")');
  assert.equal(
    buildCreateIndex('postgresql', 'orders', idx, 'public', 'mysql'),
    'CREATE INDEX "ix_status" ON "public"."orders" ("status")',
  );
  assert.equal(
    buildCreateIndex('mysql', 'orders', idx),
    'CREATE INDEX `ix_status` ON `orders` (`status`) USING BTREE',
  );
  assert.equal(
    buildCreateIndex('mysql', 'orders', { ...idx, method: 'FULLTEXT' }),
    'CREATE FULLTEXT INDEX `ix_status` ON `orders` (`status`)',
  );
});
