import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAlterTable, buildCount, buildCreateTable, buildDeleteMany, buildExplain, buildInsert, buildKeysetWhere, buildMonthlySeriesExpr, buildRenameTable, buildSelectTable, buildTableMaintenance } from '../src/sql/ddl';
import { ENGINES } from '../src/engines';
import type { DialectId } from '../src/types';

// §12.6 第 3 条：离线趋势/预测要按月聚合，任何方言落到通用 FORMAT 分支都会生成跑不通的 SQL
const MONTHLY_FN: Record<DialectId, string> = {
  sqlite: 'strftime',
  mysql: 'DATE_FORMAT',
  postgres: 'to_char',
  mssql: 'FORMAT',
  oracle: 'to_char',
  clickhouse: 'formatDateTime',
  dm: 'to_char',
  tdengine: 'TO_CHAR',
  influxdb: 'date_format',
};

test('buildMonthlySeriesExpr has dialect-correct SQL for every SQL engine', () => {
  const sqlEngines = ENGINES.filter((meta) => meta.dialect);
  for (const meta of sqlEngines) {
    const expr = buildMonthlySeriesExpr(meta.id, 'created_at');
    assert.ok(expr.startsWith(`${MONTHLY_FN[meta.dialect!]}(`), `${meta.id} -> ${expr}`);
    assert.ok(expr.includes('created_at'), `${meta.id} -> ${expr}`);
    assert.ok(/%Y-%m|YYYY-MM|yyyy-MM/.test(expr), `${meta.id} 缺少年月格式 -> ${expr}`);
  }
  // 新增方言时必须同步 MONTHLY_FN；新增协议别名则自动复用所属方言
  for (const dialect of Object.keys(MONTHLY_FN) as DialectId[]) {
    assert.ok(
      sqlEngines.some((meta) => meta.dialect === dialect),
      `方言 ${dialect} 没有对应引擎`,
    );
  }
});

const cols = [
  { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, autoIncrement: true },
  { name: 'title', type: 'TEXT', nullable: false },
  { name: 'done', type: 'INTEGER', nullable: true },
  { name: 'created_at', type: 'TEXT', defaultValue: 'CURRENT_TIMESTAMP' },
];

test('sqlite create table emits exactly one primary key and autoincrement', () => {
  const ddl = buildCreateTable('sqlite', { table: 'tasks', columns: cols });
  assert.match(ddl, /"id" INTEGER PRIMARY KEY AUTOINCREMENT/);
  assert.equal((ddl.match(/PRIMARY KEY/g) ?? []).length, 1);
  assert.match(ddl, /"title" TEXT NOT NULL/);
  assert.match(ddl, /DEFAULT CURRENT_TIMESTAMP/);
});

test('mysql create table includes auto increment and table options', () => {
  const ddl = buildCreateTable('mysql', { table: 'tasks', columns: cols });
  assert.match(ddl, /`id` INTEGER AUTO_INCREMENT/);
  assert.match(ddl, /PRIMARY KEY \(`id`\)/);
  assert.match(ddl, /ENGINE=InnoDB/);
});

test('postgres create table uses serial for auto increment integer columns', () => {
  const ddl = buildCreateTable('postgresql', { table: 'tasks', columns: cols });
  assert.match(ddl, /"id" SERIAL/);
  assert.match(ddl, /PRIMARY KEY \("id"\)/);
});

test('postgres multi-row insert numbers placeholders across rows', () => {
  const sql = buildInsert('postgresql', 't', ['a', 'b'], 2);
  assert.match(sql, /\$1, \$2\), \(\$3, \$4/);
});

test('alter table builds multiple statements and rejects sqlite type changes', () => {
  const statements = buildAlterTable('postgresql', 't', [
    { op: 'add_column', column: { name: 'note', type: 'text', nullable: true } },
    { op: 'rename_column', from: 'note', to: 'memo' },
    { op: 'add_index', index: { name: 'ix_t_memo', columns: ['memo'], unique: false } },
  ]);
  assert.equal(statements.length, 3);
  assert.throws(() => buildAlterTable('sqlite', 't', [{ op: 'alter_column', name: 'a', type: 'TEXT' }]), /SQLite/);
});

test('explain dialect per engine', () => {
  assert.match(buildExplain('sqlite', 'SELECT 1'), /EXPLAIN QUERY PLAN/);
  assert.match(buildExplain('mysql', 'SELECT 1'), /EXPLAIN FORMAT=JSON/);
  assert.match(buildExplain('postgresql', 'SELECT 1'), /EXPLAIN \(FORMAT JSON/);
});

test('buildExplain 只接受方言感知的单条明确只读语句', () => {
  assert.equal(buildExplain('postgresql', '  SELECT 1;  '), 'EXPLAIN (FORMAT JSON) SELECT 1');
  assert.equal(buildExplain('sqlite', 'SELECT 1;;'), 'EXPLAIN QUERY PLAN SELECT 1', '空分号不是额外可执行语句');
  assert.equal(
    buildExplain('postgresql', 'SELECT $$a;b$$ AS note'),
    'EXPLAIN (FORMAT JSON) SELECT $$a;b$$ AS note',
    'PG 美元引用里的分号不能当成多语句',
  );
  assert.equal(
    buildExplain('mysql', String.raw`SELECT 'a\';b' AS note`),
    String.raw`EXPLAIN FORMAT=JSON SELECT 'a\';b' AS note`,
    'MySQL 反斜杠转义里的分号不能当成多语句',
  );

  const rejected: Array<[Parameters<typeof buildExplain>[0], string, string]> = [
    ['sqlite', 'SELECT 1; DELETE FROM probe', 'EXPLAIN_SQL_MULTIPLE'],
    ['sqlite', 'SELECT 1; SELECT 2', 'EXPLAIN_SQL_MULTIPLE'],
    ['sqlite', 'DELETE FROM probe', 'EXPLAIN_SQL_NOT_READONLY'],
    ['sqlite', 'UPDATE probe SET note = \'x\' WHERE id = 1', 'EXPLAIN_SQL_NOT_READONLY'],
    ['sqlite', 'SELECT * FROM probe FOR UPDATE', 'EXPLAIN_SQL_NOT_READONLY'],
    ['sqlite', 'SELEC 1', 'EXPLAIN_SQL_NOT_READONLY'],
    ['postgresql', 'EXPLAIN (ANALYZE) DELETE FROM probe', 'EXPLAIN_SQL_NOT_READONLY'],
    ['postgresql', 'EXPLAIN ANALYZE SELECT 1', 'EXPLAIN_SQL_NOT_READONLY'],
    ['postgresql', 'EXPLAIN (FORMAT JSON) SELECT 1', 'EXPLAIN_SQL_NESTED'],
    ['sqlite', '   ', 'EXPLAIN_SQL_EMPTY'],
  ];
  for (const [engine, sql, code] of rejected) {
    assert.throws(() => buildExplain(engine, sql), (error: any) => error.code === code, `${engine}: ${sql}`);
  }
});

test('foreign keys are emitted inside create table and skipped for clickhouse', () => {
  const fk = { name: 'fk_tasks_owner', columns: ['owner_id'], refTable: 'users', refColumns: ['id'], onDelete: 'CASCADE' };
  const sqlite = buildCreateTable('sqlite', { table: 'tasks', columns: cols, foreignKeys: [fk] });
  assert.match(sqlite, /CONSTRAINT "fk_tasks_owner" FOREIGN KEY \("owner_id"\) REFERENCES "users" \("id"\) ON DELETE CASCADE/);
  const clickhouse = buildCreateTable('clickhouse', { table: 'tasks', columns: cols, foreignKeys: [fk] });
  assert.doesNotMatch(clickhouse, /FOREIGN KEY/);
});

test('alter table adds and drops foreign keys per engine', () => {
  const fk = { name: 'fk_audio_album', columns: ['album_id'], refTable: 'm_audio_album', refColumns: ['id'], refSchema: 'media', onDelete: 'RESTRICT', onUpdate: 'CASCADE' };
  const mysql = buildAlterTable('mysql', 'm_audio', [{ op: 'add_foreign_key', fk }], 'media');
  assert.deepEqual(mysql, [
    'ALTER TABLE `media`.`m_audio` ADD CONSTRAINT `fk_audio_album` FOREIGN KEY (`album_id`) REFERENCES `media`.`m_audio_album` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE',
  ]);
  assert.match(buildAlterTable('postgresql', 'audio', [{ op: 'add_foreign_key', fk: { ...fk, refSchema: undefined } }], 'public')[0], /ADD CONSTRAINT "fk_audio_album" FOREIGN KEY/);
  assert.match(buildAlterTable('mysql', 'audio', [{ op: 'drop_foreign_key', name: 'fk_audio_album' }])[0], /DROP FOREIGN KEY `fk_audio_album`/);
  assert.match(buildAlterTable('postgresql', 'audio', [{ op: 'drop_foreign_key', name: 'fk_audio_album' }])[0], /DROP CONSTRAINT "fk_audio_album"/);
  assert.throws(() => buildAlterTable('sqlite', 'audio', [{ op: 'add_foreign_key', fk }]), /重建表/);
});

test('table and column comments emit dialect statements', () => {
  assert.deepEqual(buildAlterTable('mysql', 'orders', [{ op: 'set_comment', comment: '电商' }], 'shop'), ['ALTER TABLE `shop`.`orders` COMMENT=\'电商\'']);
  assert.match(buildAlterTable('mysql', 'orders', [{ op: 'set_comment', comment: "a'b" }])[0], /COMMENT='a''b'/);
  assert.deepEqual(buildAlterTable('postgresql', 'orders', [{ op: 'set_comment', comment: 'x' }], 'public'), [`COMMENT ON TABLE "public"."orders" IS 'x'`]);
  assert.deepEqual(buildAlterTable('oracle', 'orders', [{ op: 'set_comment', comment: 'x' }]), ['COMMENT ON TABLE "orders" IS \'x\'']);
  assert.throws(() => buildAlterTable('clickhouse', 'orders', [{ op: 'set_comment', comment: 'x' }]), /不支持表注释/);
  assert.match(
    buildAlterTable('mysql', 'orders', [{ op: 'alter_column', name: 'status', type: 'varchar(32)', nullable: true, comment: '状态' }])[0],
    /MODIFY COLUMN `status` varchar\(32\) NULL COMMENT '状态'/,
  );
  assert.match(
    buildAlterTable('postgresql', 'orders', [{ op: 'alter_column', name: 'status', type: 'varchar(32)', comment: '状态' }], 'public')[1],
    /COMMENT ON COLUMN "public"\."orders"\."status" IS '状态'/,
  );
});

test('index method maps to dialect syntax', () => {
  assert.deepEqual(buildAlterTable('mysql', 'orders', [{ op: 'add_index', index: { name: 'ft_note', columns: ['note'], method: 'FULLTEXT' } }]), [
    'CREATE FULLTEXT INDEX `ft_note` ON `orders` (`note`)',
  ]);
  assert.equal(
    buildAlterTable('mysql', 'orders', [{ op: 'add_index', index: { name: 'ix_status', columns: ['status'], method: 'BTREE', unique: true } }])[0],
    'CREATE UNIQUE INDEX `ix_status` ON `orders` (`status`) USING BTREE',
  );
  assert.equal(
    buildAlterTable('postgresql', 'orders', [{ op: 'add_index', index: { name: 'ix_status', columns: ['status'], method: 'hash' } }], 'public')[0],
    'CREATE INDEX "ix_status" USING HASH ON "public"."orders" ("status")',
  );
});

test('rename table uses engine-specific syntax', () => {
  assert.match(buildRenameTable('mysql', 'old', 'new', 'shop'), /RENAME TABLE `shop`\.`old` TO `shop`\.`new`/);
  assert.match(buildRenameTable('postgresql', 'old', 'new', 'public'), /ALTER TABLE "public"\."old" RENAME TO "new"/);
  assert.match(buildRenameTable('sqlserver', 'old', 'new', 'dbo'), /sp_rename 'dbo\.old', 'new'/);
});

test('maintenance plans respect engine capabilities', () => {
  assert.deepEqual(buildTableMaintenance('mysql', 'orders', 'optimize', 'shop'), ['OPTIMIZE TABLE `shop`.`orders`']);
  assert.deepEqual(buildTableMaintenance('postgresql', 'orders', 'vacuum', 'public'), ['VACUUM "public"."orders"']);
  assert.equal(buildTableMaintenance('sqlite', 'orders', 'repair'), null);
  assert.equal(buildTableMaintenance('oracle', 'orders', 'optimize'), null);
});

test('batch delete builds one OR group per key', () => {
  const sql = buildDeleteMany('postgresql', 't', ['id'], 2);
  assert.match(sql, /DELETE FROM "t" WHERE \("id" = \$1\) OR \("id" = \$2\)/);
});

test('count reuses the grid filter so totals and paging agree', () => {
  assert.equal(buildCount('mysql', 'orders'), 'SELECT COUNT(*) AS `count` FROM `orders`');
  assert.equal(
    buildCount('mysql', 'orders', 'shop', "status = 'PAID'"),
    "SELECT COUNT(*) AS `count` FROM `shop`.`orders` WHERE status = 'PAID'",
  );
});

test('buildKeysetWhere emits single- and multi-column cursors per dialect', () => {
  // 单列主键、asc：id > 9（mysql 反引号）
  assert.equal(buildKeysetWhere('mysql', ['id'], ['asc'], [9]), '`id` > 9');
  // 单列、desc：id < 9（postgresql 双引号）
  assert.equal(buildKeysetWhere('postgresql', ['id'], ['desc'], [9]), '"id" < 9');
  // 字符串键值加引号，单引号翻倍转义
  assert.equal(buildKeysetWhere('mysql', ['name'], ['asc'], ["O'Brien"]), "`name` > 'O''Brien'");
  // P1-9：NULL 键值没有可靠的三值逻辑比较，整体返回 null 让调用方回退 offset
  assert.equal(buildKeysetWhere('sqlite', ['id'], ['asc'], [null]), null);
  assert.equal(buildKeysetWhere('mysql', ['region', 'id'], ['asc', 'asc'], ['AP', null]), null);
  assert.equal(buildKeysetWhere('sqlite', ['id'], ['asc'], []), null);
  // 复合主键 (region, id) 升序：行值游标展开成 OR 组（term0 先，term1 后）
  assert.equal(
    buildKeysetWhere('mysql', ['region', 'id'], ['asc', 'asc'], ['AP', 7]),
    "( `region` > 'AP' OR (`region` = 'AP' AND `id` > 7) )",
  );
});

test('DM8 dialect uses Oracle-compatible types, LIMIT pagination and EXPLAIN', () => {
  const ddl = buildCreateTable('dm', { table: 'tasks', columns: cols, schema: 'SYSDBA' });
  assert.match(ddl, /"SYSDBA"\."tasks"/);
  assert.match(ddl, /"id" NUMBER\(10\) GENERATED BY DEFAULT AS IDENTITY/);
  assert.match(ddl, /"title" VARCHAR2\(4000\)/);
  assert.match(buildSelectTable('dm', 'tasks', { limit: 10, offset: 5 }), /LIMIT 10 OFFSET 5/);
  assert.equal(buildExplain('dm', 'SELECT 1'), 'EXPLAIN SELECT 1');
  assert.match(buildInsert('dm', 't', ['a', 'b'], 2), /\?, \?\), \(\?, \?/);
});
