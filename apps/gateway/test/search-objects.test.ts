import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentContextBundle, ConnectionConfig, DatabaseSchema, Engine, TableInfo } from '@aidb/core';
import type { ConnectionManager } from '../src/manager';
import type { Store } from '../src/store';
import { escapeLikeBackslash, escapeLikeLiteral, likeCondition, searchDatabase } from '../src/features/search';
import { buildDictionary } from '../src/features/dictionary';

function conn(engine: Engine = 'sqlite'): ConnectionConfig {
  return { id: 'c1', name: 'test', engine, database: 'main' } as ConnectionConfig;
}

function textColumn(name: string, type = 'text') {
  return { name, type, nullable: true, primaryKey: false };
}

function table(name: string, columns: Array<{ name: string; type?: string }> = [{ name: 'note', type: 'text' }], extra: Partial<TableInfo> = {}): TableInfo {
  return { name, type: 'table', columns: columns.map((c) => textColumn(c.name, c.type)), ...extra };
}

function bundle(disabledTables: string[] = [], disabledColumns: Record<string, string[]> = {}): AgentContextBundle {
  return { connectionId: 'c1', database: 'main', disabledTables, disabledColumns, tableMeta: {}, columnMeta: {}, relations: [] } as unknown as AgentContextBundle;
}

type Recorded = { schema: unknown[][]; queries: Array<{ id: string; sql: string; opts: any }> };

function fakeStore(b: AgentContextBundle | undefined = bundle(), connection: ConnectionConfig | undefined = conn()) {
  return { getConnection: () => connection, agentContextBundle: () => b } as unknown as Store;
}

function fakeManager(
  schemas: DatabaseSchema[],
  queryImpl: (sql: string, opts: any, index: number) => Promise<any> = async () => ({ sets: [{ columns: [{ name: 'note' }], rows: [['hit']] }] }),
): { manager: ConnectionManager; rec: Recorded } {
  const rec: Recorded = { schema: [], queries: [] };
  const manager = {
    schema: async (...args: unknown[]) => {
      rec.schema.push(args);
      return schemas;
    },
    query: async (id: string, sql: string, opts: any) => {
      rec.queries.push({ id, sql, opts });
      return queryImpl(sql, opts, rec.queries.length - 1);
    },
  } as unknown as ConnectionManager;
  return { manager, rec };
}

const emptySchema = (tables: TableInfo[]): DatabaseSchema[] => [{ name: 'main', tables }];

test('禁用表/列不参与对象命中，也不进入数据搜索的 WHERE', async () => {
  const { manager, rec } = fakeManager(emptySchema([
    table('orders', [{ name: 'note' }, { name: 'secret' }, { name: 'id', type: 'integer' }]),
    table('audit_log'),
  ]));
  const store = fakeStore(bundle(['audit_log'], { orders: ['secret'] }));
  const result = await searchDatabase(store, manager, 'c1', 'main', 'o');
  assert.deepEqual(result.objects.map((o) => `${o.kind}:${o.table}:${o.column ?? ''}`), ['table:orders:', 'column:orders:note']);
  assert.equal(result.objects.some((o) => o.table === 'audit_log'), false);
  assert.equal(result.objects.some((o) => o.column === 'secret'), false);
  assert.equal(rec.queries.length, 1);
  assert.match(rec.queries[0].sql, /"note" LIKE/);
  assert.equal(rec.queries[0].sql.includes('"secret"'), false, '禁用列不能出现在 LIKE 条件里');
  assert.equal(result.scannedTables, 1);
  assert.equal(result.candidateTables, 1);
});

test('database 透传给 schema；无 database 时既有语义不套用业务上下文', async () => {
  const store = fakeStore(undefined);
  const { manager, rec } = fakeManager(emptySchema([table('t1')]));
  await searchDatabase(store, manager, 'c1', 'analytics', 'x');
  assert.equal(rec.schema[0][0], 'c1');
  assert.equal(rec.schema[0][1], 'analytics');
  assert.equal(rec.schema[0][2], false);
  assert.equal(rec.schema[0][3], undefined, '不覆盖 schema 缓存 TTL');
  assert.deepEqual(Object.keys(rec.schema[0][4] as object).sort(), ['executionId', 'signal', 'timeoutMs']);
});

test('LIKE 元字符转义为 ESCAPE !，多列 OR，按引擎写字符串字面量', async () => {
  assert.equal(escapeLikeLiteral('100%_a!b'), '100!%!_a!!b');
  const { manager, rec } = fakeManager(emptySchema([table('t', [{ name: 'note' }, { name: 'title' }])]));
  await searchDatabase(fakeStore(), manager, 'c1', 'main', '100%!x_y');
  const sql = rec.queries[0].sql;
  assert.match(sql, /"note" LIKE '%100!%!!x!_y%' ESCAPE '!' OR "title" LIKE '%100!%!!x!_y%' ESCAPE '!'/);
  assert.match(sql, /LIMIT 5$/);
  assert.equal(rec.queries[0].opts.maxRows, 5);
  assert.equal(rec.queries[0].opts.allowMulti, false);
  assert.equal(rec.queries[0].opts.autoLimit, false);
  assert.equal(rec.queries[0].opts.actor, 'user');

  const mysql = fakeManager(emptySchema([table('t')]));
  await searchDatabase(fakeStore(undefined, conn('mysql')), mysql.manager, 'c1', 'main', 'a\\b');
  assert.ok(mysql.rec.queries[0].sql.includes("'%a\\\\b%'"), mysql.rec.queries[0].sql);
});

test('LIKE 转义按方言：标准 SQL 用 ESCAPE !，ClickHouse/TDengine 用反斜杠且不写 ESCAPE 子句', () => {
  for (const engine of ['sqlite', 'mysql', 'postgresql', 'sqlserver', 'oracle', 'dm', 'influxdb', 'mariadb', 'kingbase', 'duckdb'] as const) {
    const sql = likeCondition('"note"', 'a%b_c!d', engine);
    assert.match(sql, / ESCAPE '!'$/, `${engine}: ${sql}`);
    assert.ok(sql.includes('%a!%b!_c!!d%'), `${engine}: ${sql}`);
  }
  for (const engine of ['clickhouse', 'tdengine'] as const) {
    const sql = likeCondition('"note"', 'a%b_c!d', engine);
    assert.equal(sql.includes('ESCAPE'), false, `${engine}: ${sql}`);
    assert.ok(sql.includes("'%a\\\\%b\\\\_c!d%'"), `${engine}: ${sql}`);
  }
  assert.equal(escapeLikeBackslash("a'b"), "a''b");
  assert.equal(escapeLikeBackslash('a\\b'), 'a\\\\\\\\b');
});

test('ClickHouse/TDengine 搜索生成的 SQL 不带 ESCAPE 子句，其余方言带 ESCAPE !', async () => {
  for (const engine of ['clickhouse', 'tdengine'] as const) {
    const { manager, rec } = fakeManager(emptySchema([table('t')]));
    await searchDatabase(fakeStore(undefined, conn(engine)), manager, 'c1', 'main', 'hit%');
    assert.ok(rec.queries[0].sql.includes("LIKE '%hit\\\\%%'"), rec.queries[0].sql);
    assert.equal(/ESCAPE/.test(rec.queries[0].sql), false, rec.queries[0].sql);
  }
  const { manager, rec } = fakeManager(emptySchema([table('t')]));
  await searchDatabase(fakeStore(undefined, conn('postgresql')), manager, 'c1', 'main', 'hit%');
  assert.match(rec.queries[0].sql, /ESCAPE '!'/);
});

test('单表失败进入 failedTables 并保留其他表结果，truncated 为 true', async () => {
  const { manager } = fakeManager(emptySchema([table('ok'), table('bad'), table('ok2')]), async (sql) => {
    if (sql.includes('"bad"')) throw new Error('permission denied');
    return { sets: [{ columns: [{ name: 'note' }], rows: [['hit']] }] };
  });
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'hit');
  assert.deepEqual(result.failedTables, [{ table: 'bad', message: 'permission denied' }]);
  assert.equal(result.data.length, 2);
  assert.equal(result.scannedTables, 3);
  assert.equal(result.skippedTables, 0);
  assert.equal(result.truncated, true);
});

test('最多扫描 25 张表，报告 candidateTables / skippedTables', async () => {
  const tables = Array.from({ length: 30 }, (_, i) => table(`t${i}`));
  const { manager, rec } = fakeManager(emptySchema(tables));
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x');
  assert.equal(rec.queries.length, 25);
  assert.equal(result.scannedTables, 25);
  assert.equal(result.candidateTables, 30);
  assert.equal(result.skippedTables, 5);
  assert.equal(result.truncated, true);
  assert.equal(result.budgetExhausted, false);
});

test('时间预算耗尽后停止扫描并设置 budgetExhausted', async () => {
  const { manager, rec } = fakeManager(emptySchema([table('a'), table('b'), table('c')]), async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { sets: [] };
  });
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'all', { timeoutMs: 100 });
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.scannedTables, 1);
  assert.equal(rec.queries.length, 1);
  assert.equal(result.skippedTables, 2);
  assert.equal(result.truncated, true);
});

test('参数透传：schema 只带 signal/executionId；query 带 signal/executionId 且有单表超时', async () => {
  const controller = new AbortController();
  const { manager, rec } = fakeManager(emptySchema([table('t')]));
  await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'all', { signal: controller.signal, executionId: 'exec-1' });
  const schemaOpts = rec.schema[0][4] as any;
  assert.equal(schemaOpts.signal, controller.signal);
  assert.equal(schemaOpts.executionId, 'exec-1');
  assert.ok(schemaOpts.timeoutMs > 0 && schemaOpts.timeoutMs <= 25000, 'schema 阶段吃同一份总预算');
  const qopts = rec.queries[0].opts;
  assert.equal(qopts.signal, controller.signal);
  assert.equal(qopts.executionId, 'exec-1');
  assert.ok(qopts.timeoutMs > 0 && qopts.timeoutMs <= 15000);
  assert.equal(qopts.database, 'main');
});

test('对象命中超过 200 条被截断并标记 objectsTruncated', async () => {
  const tables = Array.from({ length: 250 }, (_, i) => ({ ...table(`match_${i}`), comment: 'hit' }));
  const { manager, rec } = fakeManager(emptySchema(tables));
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'hit', 'objects');
  assert.equal(result.objects.length, 200);
  assert.equal(result.objectsTruncated, true);
  assert.equal(result.truncated, true);
  assert.equal(rec.queries.length, 0);
  assert.equal(result.scannedTables, 0);
});

test('预先取消的 signal 直接抛 ABORTED，不读 schema', async () => {
  const controller = new AbortController();
  controller.abort();
  const { manager, rec } = fakeManager(emptySchema([table('t')]));
  await assert.rejects(
    searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'all', { signal: controller.signal }),
    (err: any) => err.code === 'ABORTED',
  );
  assert.equal(rec.schema.length, 0);
  assert.equal(rec.queries.length, 0);
});

test('查询抛 ABORTED（executionId 取消）时向上抛，不当作单表失败继续扫', async () => {
  const { manager, rec } = fakeManager(emptySchema([table('a'), table('b')]), async () => {
    throw Object.assign(new Error('工具执行已取消'), { code: 'ABORTED' });
  });
  await assert.rejects(
    searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'all', { executionId: 'exec-2' }),
    (err: any) => err.code === 'ABORTED',
  );
  assert.equal(rec.queries.length, 1);
});

test('scope=objects 不查数据；scope=data 不返回对象', async () => {
  const { manager, rec } = fakeManager(emptySchema([table('note_tbl')]));
  const objectsOnly = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'note', 'objects');
  assert.deepEqual(objectsOnly.objects.map((o) => o.kind), ['table', 'column']);
  assert.equal(objectsOnly.data.length, 0);
  assert.equal(objectsOnly.candidateTables, 0);
  assert.equal(rec.queries.length, 0);
  const dataOnly = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'note', 'data');
  assert.equal(dataOnly.objects.length, 0);
  assert.equal(rec.queries.length, 1);
});

test('数据字典 DDL 输出外键，schema 选项透传', async () => {
  const t: TableInfo = {
    ...table('orders', [{ name: 'id', type: 'integer' }, { name: 'customer_id', type: 'integer' }]),
    columns: [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'customer_id', type: 'integer', nullable: false, primaryKey: false },
    ],
    foreignKeys: [{ name: 'fk_orders_customer', columns: ['customer_id'], refTable: 'customer', refColumns: ['id'], onDelete: 'CASCADE' }],
  };
  const { manager, rec } = fakeManager(emptySchema([t]));
  const controller = new AbortController();
  const dict = await buildDictionary(fakeStore(), manager, 'c1', 'main', { signal: controller.signal, executionId: 'exec-3' });
  assert.match(dict.sql, /CONSTRAINT "fk_orders_customer" FOREIGN KEY \("customer_id"\) REFERENCES "customer" \("id"\) ON DELETE CASCADE/);
  assert.match(dict.sql, /"id" integer NOT NULL PRIMARY KEY/);
  assert.match(dict.markdown, /外键/);
  assert.equal(rec.schema[0][2], true, '字典仍强制刷新 schema');
  const opts = rec.schema[0][4] as any;
  assert.equal(opts.signal, controller.signal);
  assert.equal(opts.executionId, 'exec-3');
  assert.equal('timeoutMs' in opts, false);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    buildDictionary(fakeStore(), manager, 'c1', 'main', { signal: aborted.signal }),
    (err: any) => err.code === 'ABORTED',
  );
});

test('schema 读取阶段计入同一份总预算：读结构耗时耗尽预算后不再扫表', async () => {
  const schemas = emptySchema([table('a'), table('b')]);
  const queries: unknown[] = [];
  const schemaCalls: unknown[][] = [];
  const manager = {
    schema: async (...args: unknown[]) => {
      schemaCalls.push(args);
      await new Promise((resolve) => setTimeout(resolve, 250));
      return schemas;
    },
    query: async (...args: unknown[]) => {
      queries.push(args);
      return { sets: [] };
    },
  } as unknown as ConnectionManager;
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'all', { timeoutMs: 100 });
  assert.equal((schemaCalls[0][4] as any).timeoutMs > 0, true, 'schema 阶段必须收到剩余预算');
  assert.equal(result.scannedTables, 0);
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.truncated, true);
  assert.equal(result.skippedTables, 2);
  assert.equal(queries.length, 0);
});

test('命中行触达单表 LIMIT 5 时标记 rowLimitTables 并置 truncated', async () => {
  const { manager } = fakeManager(emptySchema([table('a')]), async () => ({
    sets: [{ columns: [{ name: 'note' }], rows: Array.from({ length: 5 }, (_, i) => [`hit ${i}`]) }],
  }));
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'hit');
  assert.deepEqual(result.rowLimitTables, ['a']);
  assert.deepEqual(result.columnLimitTables, []);
  assert.equal(result.truncated, true);
  assert.equal(result.skippedTables, 0);
});

test('文本列超过 6 列时只用前 6 列并标记 columnLimitTables', async () => {
  const cols = Array.from({ length: 7 }, (_, i) => ({ name: `c${i}`, type: 'text' }));
  const { manager, rec } = fakeManager(emptySchema([table('wide', cols)]), async () => ({ sets: [] }));
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'data');
  assert.deepEqual(result.columnLimitTables, ['wide']);
  assert.equal(result.truncated, true);
  const sql = rec.queries[0].sql;
  assert.equal((sql.match(/LIKE/g) ?? []).length, 6);
  assert.equal(sql.includes('"c6"'), false);
});

test('候选表全部扫完只是收尾超时，不误报 budgetExhausted / truncated', async () => {
  const { manager } = fakeManager(emptySchema([table('a')]), async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { sets: [] };
  });
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'data', { timeoutMs: 100 });
  assert.equal(result.scannedTables, 1);
  assert.equal(result.candidateTables, 1);
  assert.equal(result.skippedTables, 0);
  assert.equal(result.budgetExhausted, false);
  assert.equal(result.truncated, false);
});

test('最后一表执行耗尽预算且还有候选表未扫，才标记 budgetExhausted', async () => {
  const { manager } = fakeManager(emptySchema([table('a'), table('b')]), async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { sets: [] };
  });
  const result = await searchDatabase(fakeStore(), manager, 'c1', 'main', 'x', 'data', { timeoutMs: 100 });
  assert.equal(result.scannedTables, 1);
  assert.equal(result.candidateTables, 2);
  assert.equal(result.skippedTables, 1);
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.truncated, true);
});
