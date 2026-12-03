import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/agent/runtime';
import {
  columnLine,
  diffLines,
  dmlCountSql,
  dmlPreviewTarget,
  dmlSampleSql,
  normalizeDmlTable,
  UNPARSABLE_TARGET_NOTE,
  documentsPreview,
  structuredPreview,
} from '../src/agent/preview';
import { quoteIdent } from '../src/sql/ident';
import type { ToolCall } from '../src/agent/types';
import type { Engine } from '../src/types';

/**
 * 写操作预演的判定内核（docs/33 G4）。
 *
 * 这里钉的是「不许编数字」：拿不准的谓词只能标成上限，读不到结构只能说没读到。
 * 审批人把这些数字当影响面签字，一条假行数比一条缺失的数字危险得多。
 */

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: 'c1', name, args });

const snapshot = {
  name: 't_order',
  kind: 'table' as const,
  columns: ['id BIGINT PRIMARY KEY', 'user_id BIGINT NOT NULL', 'amount_cents INTEGER', 'created_at DATETIME'],
  indexes: ['idx_user (user_id)', 'uk_no (order_no) UNIQUE'],
};

test('列行渲染确定：默认值、注释与主键都只有一种写法', () => {
  assert.equal(columnLine({ name: 'id', type: 'bigint', primaryKey: true }), 'id BIGINT PRIMARY KEY');
  assert.equal(columnLine({ name: 'a', type: 'varchar(20)', nullable: false }), 'a VARCHAR(20) NOT NULL');
  assert.equal(columnLine({ name: 'b', type: 'int', defaultValue: '0' }), 'b INT DEFAULT 0');
  assert.equal(columnLine({ name: 'c', type: 'text', unique: true, primaryKey: true }), 'c TEXT PRIMARY KEY');
  assert.equal(columnLine({ name: 'd', type: 'int', comment: "it's ok" }), `d INT COMMENT 'it''s ok'`);
});

test('diffLines：新增/删除/改类型都能读出方向', () => {
  assert.deepEqual(diffLines(['a', 'b'], ['a', 'b']), ['  a', '  b']);
  assert.deepEqual(diffLines(['a'], ['a', 'b']), ['  a', '+ b']);
  assert.deepEqual(diffLines(['a', 'b'], ['a']), ['  a', '- b']);
  // 同名列改类型 = 一删一增，不能被集合差抵消成「没变」
  assert.deepEqual(diffLines(['x INT'], ['x BIGINT']), ['- x INT', '+ x BIGINT']);
  assert.deepEqual(diffLines([], ['x INT']), ['+ x INT']);
});

test('create_table：无快照时只列计划，有同名对象时如实提示冲突', () => {
  const create = call('create_table', { table: 't_new', columns: [{ name: 'id', type: 'int', primaryKey: true }] });
  const cold = structuredPreview(create, undefined);
  assert.equal(cold?.kind, 'ddl');
  assert.equal(cold?.notes?.join(" ").includes('无法读取当前结构'), true);
  assert.deepEqual(cold?.diff, ['+ table t_new', '+ column id INT PRIMARY KEY']);

  const exists = structuredPreview(create, { ...snapshot, name: 't_new' });
  assert.equal(exists?.notes?.join(" ").includes('已存在'), true);
  assert.equal(exists?.diff?.some((line) => line.startsWith('- ')), true);
});

test('alter_table：四种操作各自算出正确的前后形状', () => {
  const add = structuredPreview(call('alter_table', { table: 't_order', operations: [{ op: 'add_column', column: { name: 'paid_at', type: 'datetime', nullable: true } }] }), snapshot);
  assert.equal(add?.diff?.filter((l) => l.startsWith('+')).length, 1);
  assert.equal(add?.diff?.includes('+ column paid_at DATETIME'), true);
  assert.equal(add?.diff?.filter((l) => l.startsWith('-')).length, 0, '加列不该把已有列标成删除');

  const drop = structuredPreview(call('alter_table', { table: 't_order', operations: [{ op: 'drop_column', name: 'amount_cents' }] }), snapshot);
  assert.equal(drop?.diff?.some((l) => l === '- column amount_cents INTEGER'), true);
  assert.equal(drop?.notes?.join(" ").includes('永久丢弃'), true);

  const rename = structuredPreview(call('alter_table', { table: 't_order', operations: [{ op: 'rename_column', from: 'amount_cents', to: 'pay_cents' }] }), snapshot);
  assert.equal(rename?.diff?.some((l) => l === '- column amount_cents INTEGER'), true);
  assert.equal(rename?.diff?.some((l) => l === '+ column pay_cents INTEGER'), true);

  const alter = structuredPreview(call('alter_table', { table: 't_order', operations: [{ op: 'alter_column', column: { name: 'amount_cents', type: 'bigint', nullable: false } }] }), snapshot);
  assert.equal(alter?.diff?.some((l) => l === '+ column amount_cents BIGINT NOT NULL'), true);
  assert.equal(alter?.notes?.join(" ").includes('隐式转换'), true);

  const dropIndex = structuredPreview(call('alter_table', { table: 't_order', operations: [{ op: 'drop_index', name: 'uk_no' }] }), snapshot);
  assert.equal(dropIndex?.diff?.some((l) => l === '- index uk_no (order_no) UNIQUE'), true);
});

test('manage_index 与 drop_object：索引增减与对象删除', () => {
  const create = structuredPreview(call('manage_index', { table: 't_order', action: 'create', index: { name: 'idx_created', columns: ['created_at'], unique: false } }), snapshot);
  assert.equal(create?.diff?.some((l) => l === '+ index idx_created (created_at)'), true);
  const drop = structuredPreview(call('manage_index', { table: 't_order', action: 'drop', name: 'idx_user' }), snapshot);
  assert.equal(drop?.diff?.some((l) => l === '- index idx_user (user_id)'), true);
  const obj = structuredPreview(call('drop_object', { kind: 'table', name: 't_order' }), snapshot);
  assert.equal(obj?.exists, true);
  assert.equal(obj?.diff?.every((l) => l.startsWith('- ')), true);
  assert.match(obj?.notes?.join(" ") ?? '', /不可恢复/);
});

test('文档类工具：数量写在参数里就不查库', () => {
  assert.deepEqual(documentsPreview(call('upsert_document', { documents: [{ _id: 1 }, { _id: 2 }] })), { kind: 'dml', rows: { affected: 2 } });
  assert.equal(documentsPreview(call('delete_documents', { ids: ['a', 'b', 'c'] }))?.rows?.affected, 3);
  assert.equal(documentsPreview(call('generate_data', { rows: 5000 }))?.rows?.affected, 5000);
  assert.equal(documentsPreview(call('upsert_document', {})), undefined);
});

test('DML 拆解：能拆谓词才算 confident', () => {
  const update = dmlPreviewTarget("UPDATE t_order SET amount_cents = 1 WHERE user_id = 7 AND note = 'WHERE hack'", 'mysql' as Engine);
  assert.equal(update?.kind, 'update');
  assert.equal(update?.table, 't_order');
  assert.equal(update?.confident, true);
  assert.match(update?.where ?? '', /user_id = 7/);
  // 字面量里的 WHERE 不算关键字（掩码后判定）
  assert.equal((update?.where ?? '').includes("'WHERE hack'"), true);

  assert.equal(dmlPreviewTarget('UPDATE t_order SET a = 1', 'mysql' as Engine)?.confident, false);
  assert.match(dmlPreviewTarget('UPDATE t_order SET a = 1', 'mysql' as Engine)?.notes?.join(" ") ?? '', /全表/);

  const deleted = dmlPreviewTarget('DELETE FROM t_order WHERE created_at < ? ', 'mysql' as Engine);
  assert.equal(deleted?.kind, 'delete');
  assert.equal(deleted?.confident, true);
  assert.equal(deleted?.where, 'created_at < ?');

  // 子查询谓词不可信：预演只能给上限
  const sub = dmlPreviewTarget('DELETE FROM t_order WHERE user_id IN (SELECT id FROM t_user WHERE vip = 1)', 'mysql' as Engine);
  assert.equal(sub?.confident, false);

  const insert = dmlPreviewTarget("INSERT INTO t_order (a, b) VALUES (1, '(2)'), (3, 4)", 'mysql' as Engine);
  assert.equal(insert?.kind, 'insert');
  assert.equal(insert?.valuesCount, 2, 'VALUES 组数按顶层括号组算，字面量里的括号不计数');

  assert.equal(dmlPreviewTarget('INSERT INTO t_order SELECT * FROM t_stage', 'mysql' as Engine)?.confident, false);
  // 多语句不预演
  assert.equal(dmlPreviewTarget('UPDATE t SET a = 1 WHERE id = 1; DELETE FROM t WHERE id = 2;', 'mysql' as Engine), undefined);
  // 非 DML 不预演
  assert.equal(dmlPreviewTarget('SELECT * FROM t_order WHERE id = 1', 'mysql' as Engine), undefined);
});

test('预演查询按方言拼装，且只读语句自带行数上限', () => {
  const target = { kind: 'update', table: 't order', where: 'id = 1', confident: true } as const;
  assert.equal(dmlCountSql(target, 'mysql' as Engine), `SELECT COUNT(*) FROM ${quoteIdent('t order', 'mysql' as Engine)} WHERE id = 1`);
  assert.equal(dmlCountSql({ kind: 'update', table: 't_order', confident: false } as never, 'mysql' as Engine), `SELECT COUNT(*) FROM ${quoteIdent('t_order', 'mysql' as Engine)}`);
  const sample = dmlSampleSql(target, 'mysql' as Engine, 5) ?? '';
  assert.match(sample, /SELECT \* FROM/);
  assert.match(sample, /LIMIT 5/);
  assert.equal(dmlSampleSql({ kind: 'insert', table: 't', confident: true } as never, 'mysql' as Engine, 5), undefined);
});

// ---------- runtime 接线：预演只问一次、进审批载荷、失败不阻塞 ----------

class PreviewProvider {
  id = 'preview';
  label = 'Preview';
  private n = 0;
  constructor(private steps: Array<{ call?: ToolCall; text?: string }>) {}
  async *stream(): AsyncGenerator<unknown> {
    const step = this.steps[Math.min(this.n, this.steps.length - 1)];
    this.n += 1;
    if (step.call) yield { type: 'tool_call', call: step.call };
    if (step.text) yield { type: 'text', text: step.text };
    yield { type: 'done', stopReason: step.call ? 'tool_use' : 'end_turn' };
  }
}

function previewRuntime(steps: Array<{ call?: ToolCall; text?: string }>, deps: Partial<Record<string, unknown>> = {}) {
  const events: Array<Record<string, unknown>> = [];
  const payloads: Array<Record<string, unknown>> = [];
  const runtime = new AgentRuntime({
    provider: new PreviewProvider(steps) as never,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: true, summary: 'ok', data: {}, meta: { durationMs: 1 } }),
    requestApproval: async (payload) => {
      payloads.push(payload as unknown as Record<string, unknown>);
      return { decision: 'allow', scope: 'once' } as const;
    },
    emit: (event) => events.push(event as Record<string, unknown>),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    ...deps,
  });
  const run = () => runtime.run({
    sessionId: 's1',
    userText: '清零订单金额',
    mode: 'ask',
    environment: 'dev',
    connectionReadonly: false,
    history: [],
    context: {},
    sessionAllowed: new Set<string>(),
    alwaysAllowed: new Set<string>(),
  } as never);
  return { run, events, payloads };
}

test('预演随审批一起送达：载荷与事件都能看到', async () => {
  const preview = { kind: 'dml', rows: { affected: 7 }, sample: { columns: ['id'], rows: [['1']] } } as const;
  const h = previewRuntime(
    [{ call: { id: 'c1', name: 'run_sql', args: { sql: 'UPDATE t_order SET amount_cents = 0 WHERE id = 3' } } }, { text: 'done' }],
    { previewApproval: async () => preview },
  );
  const outcome = await h.run();
  assert.equal(outcome.status, 'done');
  assert.equal(h.payloads.length, 1);
  assert.deepEqual(h.payloads[0].preview, preview);
  const event = h.events.find((e) => e.type === 'approval_required') as { call: Record<string, unknown> };
  assert.deepEqual(event.call.preview, preview, 'SSE 事件里也要带预演，远程与移动端才知道要显示什么');
});

test('预演失败不阻塞审批，也不编出空结构', async () => {
  const h = previewRuntime(
    [{ call: { id: 'c1', name: 'run_sql', args: { sql: 'UPDATE t_order SET a = 1 WHERE id = 3' } } }, { text: 'done' }],
    { previewApproval: async () => { throw new Error('schema 读取超时'); } },
  );
  const outcome = await h.run();
  assert.equal(outcome.status, 'done');
  assert.equal(h.payloads[0].preview, undefined);
});

test('只读调用不做预演：不为此多打一次查询', async () => {
  let asked = 0;
  const h = previewRuntime(
    [{ call: { id: 'c1', name: 'run_sql', args: { sql: 'SELECT * FROM t_order LIMIT 1' } } }, { text: 'done' }],
    { previewApproval: async () => { asked += 1; return { kind: 'dml' }; } },
  );
  await h.run();
  assert.equal(asked, 0);
});

test('目标拆解：别名与库名前缀要能拼成真表名，多表写法必须认怂', () => {
  const limited = dmlPreviewTarget('UPDATE shop.orders o SET status = 2 WHERE created_at < ? LIMIT 100', 'mysql');
  // 目标本身拆得开（countable），但 LIMIT 让「按同一谓词数行」不成立 → confident 必须为 false
  assert.equal(limited?.countable, true);
  assert.equal(limited?.confident, false, '带 LIMIT 的更新不能拿 WHERE 的行数当受影响行数');
  const qualified = dmlPreviewTarget('UPDATE shop.orders AS o SET o.status = 2 WHERE o.id < 10', 'mysql');
  assert.equal(qualified?.countable, true);
  assert.equal(qualified?.table, 'shop.orders', '别名剥掉，库名保留在展示名里');
  assert.deepEqual(qualified?.qualified, ['shop', 'orders']);
  assert.ok(dmlCountSql(qualified!, 'mysql').includes('`shop`.`orders`'), '库名与表名分别引用：' + dmlCountSql(qualified!, 'mysql'));
  assert.ok(dmlSampleSql(qualified!, 'mysql', 5)?.includes('`shop`.`orders`'));
  const multi = dmlPreviewTarget('UPDATE a, b SET a.x = b.y WHERE a.id = b.id', 'mysql');
  assert.equal(multi?.countable, false);
  assert.ok(multi?.notes?.includes(UNPARSABLE_TARGET_NOTE), JSON.stringify(multi?.notes));
  assert.equal(dmlSampleSql(multi!, 'mysql', 5), undefined, '拆不成单表就不出样例 SQL');
  const joined = dmlPreviewTarget('DELETE t FROM orders t JOIN users u ON t.uid = u.id WHERE u.vip = 0', 'mysql');
  assert.equal(joined?.countable, false, '多表 DELETE 的行数不属于单表，不能报数字');
  const mssql = dmlPreviewTarget('UPDATE [dbo].[orders] SET status = 2 WHERE id < 10', 'sqlserver');
  assert.equal(mssql?.countable, true);
  assert.ok(dmlCountSql(mssql!, 'sqlserver').includes('[dbo].[orders]'), dmlCountSql(mssql!, 'sqlserver'));
  const insertQualified = dmlPreviewTarget('INSERT INTO shop.orders (id) VALUES (1), (2)', 'mysql');
  assert.equal(insertQualified?.valuesCount, 2);
  assert.ok(dmlCountSql(insertQualified!, 'mysql').includes('`shop`.`orders`'));
});

test('normalizeDmlTable：只接受 [库.][模式.]表 与一个别名', () => {
  assert.deepEqual(normalizeDmlTable('shop.orders o'), { table: 'shop.orders', qualified: ['shop', 'orders'], countable: true });
  assert.deepEqual(normalizeDmlTable('`dbo`.`orders`'), { table: 'dbo.orders', qualified: ['dbo', 'orders'], countable: true });
  assert.deepEqual(normalizeDmlTable('orders o, users u'), { table: 'orders', countable: false });
  assert.deepEqual(normalizeDmlTable('orders AS o EXTRA'), { table: 'orders', countable: false });
  assert.deepEqual(normalizeDmlTable('func(orders)'), { table: 'func(orders)', countable: false });
  assert.deepEqual(normalizeDmlTable('a.b.c.d'), { table: 'a.b.c.d', countable: false });
});
