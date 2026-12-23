import test from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectionConfig, DatabaseSchema } from '@aidb/core';
import { auditDatabaseTool } from '../src/executor/analysis';

// 业务上下文禁用的列不能通过 audit_database 的 findings / 详情 / 建议 SQL 回显（review-wiring P2-1）。
const conn = { id: 'c1', name: 'Demo', engine: 'sqlite', database: 'main' } as ConnectionConfig;

function schema(): DatabaseSchema[] {
  return [{
    name: 'main',
    tables: [
      {
        name: 'orders',
        type: 'table',
        columns: [
          { name: 'id', type: 'INTEGER', nullable: false, primaryKey: false },
          { name: 'salary', type: 'INTEGER', nullable: false, primaryKey: false },
          { name: 'name', type: 'TEXT', nullable: false, primaryKey: false },
          { name: 'customer_id', type: 'INTEGER', nullable: false, primaryKey: false },
        ],
        indexes: [
          { name: 'idx_salary_a', columns: ['salary'], unique: false },
          { name: 'idx_salary_b', columns: ['salary'], unique: false },
          { name: 'idx_name_a', columns: ['name'], unique: false },
          { name: 'idx_name_b', columns: ['name'], unique: false },
        ],
        foreignKeys: [
          { columns: ['salary'], refTable: 'secrets', refColumns: ['id'] },
          { columns: ['customer_id'], refTable: 'customers', refColumns: ['id'] },
        ],
      },
      { name: 'secrets', type: 'table', columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }] },
      { name: 'customers', type: 'table', columns: [{ name: 'id', type: 'INTEGER', nullable: false, primaryKey: true }] },
    ],
  }];
}

function services(queried: string[]) {
  return {
    started: Date.now(),
    manager: {
      schema: async () => schema(),
      query: async (_id: string, sql: string) => { queried.push(sql); return { sets: [{ rows: [[5]] }], messages: [], durationMs: 1 }; },
    },
    requireConnection: () => conn,
    databaseOf: () => 'main',
    ref: (_engine: unknown, table: { name: string }) => table.name,
    schemaFor: () => undefined,
  } as any;
}

test('audit_database 按 disabledColumns 裁剪 findings：禁用列名/建议 SQL 不出现在结果里', async () => {
  const queried: string[] = [];
  const res = await auditDatabaseTool.handler(
    { id: 'a1', name: 'audit_database', args: { connectionId: 'c1' } },
    { sessionId: 's1', connectionId: 'c1', database: 'main', disabledTables: ['secrets'], disabledColumns: { orders: ['salary'] } },
    services(queried),
  );
  assert.equal(res.ok, true, res.error?.message);
  const data = res.data as any;
  const text = JSON.stringify(data).toLowerCase();
  assert.ok(!text.includes('salary'), '结果里不能出现禁用列名（含索引名等间接回显）');
  assert.ok(!text.includes('secrets'), '指向禁用表的 FK 引用不能回显');
  assert.equal(data.summary.tablesChecked, 2, '禁用表 secrets 不计入体检');
  assert.ok(data.findings.some((f: any) => f.code === 'NO_PRIMARY_KEY' && f.table === 'orders'), '缺主键仍应报告');
  const noPk = data.findings.find((f: any) => f.code === 'NO_PRIMARY_KEY');
  assert.match(String(noPk.suggestedSql), /PRIMARY KEY \("id"\)/, '建议 SQL 用未禁用的候选列');
  assert.ok(data.findings.some((f: any) => f.code === 'FK_WITHOUT_INDEX' && /customer_id/.test(f.detail)), '未禁用的外键照常报告');
  assert.ok(data.findings.some((f: any) => f.code === 'DUPLICATE_INDEX' && /idx_name/.test(f.detail)), '未禁用列的重复索引照常报告');
  assert.ok(data.findings.every((f: any) => !/salary/i.test(JSON.stringify(f)) && !/secrets/i.test(JSON.stringify(f))));
});

test('audit_database 不施加禁用时仍按原样给出完整 findings（无回归）', async () => {
  const queried: string[] = [];
  const res = await auditDatabaseTool.handler(
    { id: 'a2', name: 'audit_database', args: { connectionId: 'c1' } },
    { sessionId: 's1', connectionId: 'c1', database: 'main' },
    services(queried),
  );
  assert.equal(res.ok, true);
  const data = res.data as any;
  assert.equal(data.summary.tablesChecked, 3);
  assert.ok(JSON.stringify(data).includes('salary'), '未禁用时应包含 salary 列');
});