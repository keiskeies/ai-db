import test from 'node:test';
import assert from 'node:assert/strict';
import { buildApprovalPreview } from '../src/approvalPreview';
import type { ConnectionManager } from '../src/manager';
import type { DatabaseSchema, ToolCall } from '@aidb/core';

/**
 * 审批预演的取数层（docs/33 G4）。
 *
 * 这里钉的是「预演绝不能反过来伤害审批」：查询失败/超时只能变成一句说明，
 * 不能变成假数字，也不能让审批弹窗出不来。manager 用桩，判定部分在
 * `packages/core/test/approval-preview.test.ts` 里已经钉过。
 */

interface QueryCall {
  sql: string;
  opts: Record<string, unknown>;
}

function fakeManager(handler: (sql: string) => { columns?: string[]; rows?: unknown[][] } | Error): { manager: ConnectionManager; calls: QueryCall[] } {
  const calls: QueryCall[] = [];
  const manager = {
    async query(_connectionId: string, sql: string, opts: Record<string, unknown>) {
      calls.push({ sql, opts });
      const result = handler(sql);
      if (result instanceof Error) throw result;
      return { sets: [{ columns: result.columns ?? [], rows: result.rows ?? [] }] };
    },
  } as unknown as ConnectionManager;
  return { manager, calls };
}

const schemas: DatabaseSchema[] = [
  {
    name: 'shop',
    tables: [
      {
        name: 't_order',
        type: 'table',
        columns: [
          { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
          { name: 'amount_cents', type: 'int', nullable: false, primaryKey: false },
        ],
        indexes: [{ name: 'idx_amount', columns: ['amount_cents'], unique: false }],
      },
    ],
  },
];

const run = (call: ToolCall, manager: ConnectionManager, extra: Record<string, unknown> = {}) =>
  buildApprovalPreview({ call, engine: 'mysql', connectionId: 'c1', database: 'shop', schemas, manager, ...extra });

test('目标拆不成单表：一条预演查询都不发', async () => {
  const { manager, calls } = fakeManager(() => ({ rows: [[999]] }));
  const preview = await run(
    { id: 'x1', name: 'run_sql', args: { sql: 'DELETE t FROM orders t JOIN users u ON t.uid = u.id WHERE u.vip = 0' } } as unknown as ToolCall,
    manager,
  );
  assert.deepEqual(calls.map((call) => call.sql), [], '拆不出单表就不该发 COUNT/采样，否则数字来自错的表');
  assert.equal(preview?.rows?.affected, undefined);
  assert.equal(preview?.rows?.upperBound, undefined);
  assert.ok(preview?.notes?.some((note) => note.includes('拆不成单表')), JSON.stringify(preview?.notes));
});

test('库名前缀的 UPDATE：预演查询要引用真表', async () => {
  const { manager, calls } = fakeManager((sql) => (/COUNT/i.test(sql) ? { rows: [[3]] } : { columns: ['id'], rows: [[1], [2]] }));
  const preview = await run(
    { id: 'x2', name: 'run_sql', args: { sql: 'UPDATE shop.orders o SET o.status = 2 WHERE o.id < 10' } } as unknown as ToolCall,
    manager,
  );
  assert.equal(preview?.rows?.affected, 3, JSON.stringify(preview));
  assert.ok(calls[0].sql.includes('`shop`.`orders`'), '库名与表名分别引用：' + calls[0].sql);
  assert.ok(!calls[0].sql.includes('`shop.orders`'), '不能出现把整段当一个标识符的假表名');
});

test('UPDATE 预演：按同一谓词数行并采样', async () => {
  const { manager, calls } = fakeManager((sql) =>
    /COUNT/i.test(sql) ? { rows: [[1203]] } : { columns: ['id', 'amount_cents'], rows: [[7, 800], [9, null]] },
  );
  const preview = await run({ id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE t_order SET amount_cents = 0 WHERE amount_cents > 100' } }, manager);
  assert.equal(preview?.kind, 'dml');
  assert.equal(preview?.rows?.affected, 1203);
  assert.equal(preview?.rows?.sampled, 2);
  assert.equal(preview?.rows?.truncated, true, '1203 行只采样 2 行必须标截断');
  assert.deepEqual(preview?.sample?.columns, ['id', 'amount_cents']);
  assert.deepEqual(preview?.sample?.rows?.[1], ['9', 'NULL'], 'NULL 要显式写出来，不能与空串混在一起');
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /COUNT/i);
  assert.match(calls[0].sql, /WHERE amount_cents > 100/, '数行必须复用同一条谓词');
  assert.match(calls[1].sql, /LIMIT 5/);
  for (const call of calls) {
    assert.equal(call.opts.allowMulti, false, '预演查询绝不允许多语句');
    assert.equal(call.opts.actor, 'agent');
    assert.equal(typeof call.opts.timeoutMs, 'number');
  }
});

test('数行失败：只留说明，不填假数字', async () => {
  const { manager, calls } = fakeManager(() => new Error('timeout'));
  const preview = await run({ id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'DELETE FROM t_order WHERE id = 5' } }, manager);
  assert.equal(preview?.rows?.affected, undefined);
  assert.equal(preview?.rows?.upperBound, undefined);
  assert.match(preview?.notes?.join(" ") ?? '', /失败|超时/);
  assert.equal(calls.length, 1, '数行失败后不再采样');
});

test('谓词拆不出来时只给上限，并且不采样', async () => {
  const { manager, calls } = fakeManager((sql) => (/COUNT/i.test(sql) ? { rows: [[900]] } : { rows: [[1]] }));
  const preview = await run(
    { id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'DELETE FROM t_order WHERE id IN (SELECT order_id FROM t_item WHERE qty > 2)' } },
    manager,
  );
  assert.equal(preview?.rows?.upperBound, 900);
  assert.equal(preview?.rows?.affected, undefined);
  assert.match(preview?.notes?.join(" ") ?? '', /上限/);
  assert.equal(calls.length, 1, '不确定的谓词不能拿去采样');
});

test('超大表：说明原因并跳过样例读取', async () => {
  const { manager, calls } = fakeManager((sql) => (/COUNT/i.test(sql) ? { rows: [[9_000_000]] } : { rows: [[1]] }));
  const preview = await run({ id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE t_order SET a = 1 WHERE a = 2' } }, manager);
  assert.equal(preview?.rows?.affected, 9000000);
  assert.equal(preview?.sample, undefined);
  assert.match(preview?.notes?.join(" ") ?? '', /超过预演阈值/);
  assert.equal(calls.length, 1);
});

test('INSERT：行数来自 VALUES 组数，不查库', async () => {
  const { manager, calls } = fakeManager(() => new Error('不该查'));
  const preview = await run({ id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'INSERT INTO t_order (id, amount_cents) VALUES (1, 2), (3, 4), (5, 6)' } }, manager);
  assert.equal(preview?.rows?.affected, 3);
  assert.equal(calls.length, 0);
});

test('无 WHERE 的全表写：如实标出来', async () => {
  const { manager } = fakeManager(() => ({ rows: [[42]] }));
  const preview = await run({ id: 'x', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE t_order SET amount_cents = 0' } }, manager);
  assert.match(preview?.notes?.join(" ") ?? '', /全表/);
  assert.equal(preview?.rows?.upperBound, 42);
});

test('alter_table：用本回合的结构算 diff', async () => {
  const { manager, calls } = fakeManager(() => new Error('不该查'));
  const preview = await run({ id: 'x', name: 'alter_table', args: { connectionId: 'c1', table: 't_order', operations: [{ op: 'add_column', column: { name: 'paid_at', type: 'datetime' } }] } }, manager);
  assert.equal(preview?.kind, 'ddl');
  assert.equal(preview?.exists, true);
  assert.equal(preview?.diff?.includes('+ column paid_at DATETIME'), true);
  assert.equal(preview?.diff?.includes('  column id BIGINT PRIMARY KEY'), true);
  assert.equal(calls.length, 0, '结构预演只读已加载的 schema，不再打查询');
});

test('跨连接调用不能拿会话连接的 schema 冒充快照', async () => {
  const { manager } = fakeManager(() => new Error('不该查'));
  const preview = await run({ id: 'x', name: 'drop_object', args: { connectionId: 'c2', kind: 'table', name: 't_order' } }, manager, { schemas: [] });
  assert.equal(preview?.kind, 'ddl');
  assert.match(preview?.notes?.join(" ") ?? '', /无法读取当前结构/);
  assert.equal(preview?.diff?.some((line) => line.startsWith('+ ')), true);
});

test('文档类工具：数量来自参数', async () => {
  const { manager, calls } = fakeManager(() => new Error('不该查'));
  const preview = await run({ id: 'x', name: 'upsert_document', args: { connectionId: 'c1', collection: 'logs', documents: [{ a: 1 }, { a: 2 }] } }, manager);
  assert.equal(preview?.rows?.affected, 2);
  assert.equal(calls.length, 0);
});
