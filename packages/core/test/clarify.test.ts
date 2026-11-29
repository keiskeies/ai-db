import test from 'node:test';
import assert from 'node:assert/strict';
import { caliberFromAnswer, caliberInstruction, calibersFromGlossary, detectAmbiguity, type CaliberNote, type ClarifyInput } from '../src/agent/clarify';
import type { ColumnInfo, Memory, TableInfo } from '../src/types';

const col = (name: string, type: string, comment?: string): ColumnInfo => ({ name, type, nullable: false, primaryKey: false, ...(comment ? { comment } : {}) });

/** 演示库 orders 的裁剪版：4 个时间列 + 两个金额列 + 一个状态列，正是 C2 要问的那张表。 */
const orders: TableInfo = { name: 'orders', type: 'table' };
const columns: ColumnInfo[] = [
  col('id', 'INTEGER'),
  col('status', 'VARCHAR(16)'),
  col('goods_amount_cents', 'INTEGER'),
  col('pay_cents', 'INTEGER'),
  col('created_at', 'DATETIME'),
  col('paid_at', 'DATETIME'),
  col('shipped_at', 'DATETIME'),
  col('completed_at', 'DATETIME'),
];
const STATUS = { status: ['pending', 'paid', 'shipped', 'delivered', 'completed', 'cancelled', 'refunded'] };

const ask = (question: string, extra: Partial<ClarifyInput> = {}) =>
  detectAmbiguity({ question, table: orders, columns, statusValues: STATUS, ...extra });

test('时间口径有多个候选时先问，且不把列名甩给用户', () => {
  const c = ask('最近 30 天订单额趋势');
  assert.ok(c, '应该出澄清卡');
  assert.equal(c!.kind, 'time');
  assert.equal(c!.options.length, 3, '候选不超过 3 个');
  assert.deepEqual(c!.options.map((o) => o.label), ['下单时间', '支付时间', '发货时间']);
  assert.ok(c!.options.every((o) => o.sampleSql && o.column), '每个候选都要能落到列与示例 SQL');
  assert.ok(c!.options[1].sampleSql!.includes('COUNT(*)'));
});

test('问题点名了时间列就不问', () => {
  assert.equal(ask('最近 30 天按 paid_at 的订单额'), undefined);
  assert.equal(ask('最近 30 天支付时间的订单额', { columns: columns.map((c) => (c.name === 'paid_at' ? col('paid_at', 'DATETIME', '支付时间') : c)) }), undefined);
});

test('没有相对时间说法就不问时间口径', () => {
  assert.equal(ask('各渠道订单额'), undefined);
});

test('只有一个时间列时没有歧义', () => {
  const single = columns.filter((c) => c.name !== 'paid_at' && c.name !== 'shipped_at' && c.name !== 'completed_at');
  assert.equal(ask('最近 30 天订单额趋势', { columns: single }), undefined);
});

test('状态取值需要业务解释时问取值，不静默选一侧', () => {
  const c = ask('有效订单有多少');
  assert.ok(c);
  assert.equal(c!.kind, 'status');
  assert.ok(c!.options[0].label.includes('paid'), `首个候选要写明包含哪些取值：${c!.options[0].label}`);
  assert.ok(c!.options[0].sampleSql!.includes("IN ('paid'"), '示例 SQL 要如实反映候选取值');
  assert.ok(c!.options.length >= 2);
});

test('取值全落进一侧时不算歧义', () => {
  const only = { status: ['paid', 'completed', 'shipped'] };
  assert.equal(ask('已支付订单有多少', { statusValues: only }), undefined);
});

test('拿不到取值样本时不猜状态含义', () => {
  assert.equal(detectAmbiguity({ question: '有效订单有多少', table: orders, columns }), undefined);
});

test('术语词典同名多条定义要先确认口径', () => {
  const glossary: Memory[] = [
    { id: 'g1', kind: 'glossary', title: '订单额', content: '按 pay_cents 统计支付金额', createdAt: '', updatedAt: '' } as Memory,
    { id: 'g2', kind: 'glossary', content: '按 goods_amount_cents 统计下单金额', title: '订单额', createdAt: '', updatedAt: '' } as Memory,
  ];
  const c = ask('今年订单额多少', { glossary });
  assert.ok(c);
  assert.equal(c!.kind, 'metric');
  assert.deepEqual(c!.options.map((o) => o.label).sort(), ['pay_cents', 'goods_amount_cents'].sort());
  assert.notEqual(c!.options[0].id, c!.options[1].id, '同名定义必须靠列区分开');
});

test('词典只有一条定义时那就是既定口径，不问', () => {
  const glossary: Memory[] = [{ id: 'g1', kind: 'glossary', title: '订单额', content: '按 pay_cents 统计支付金额', createdAt: '', updatedAt: '' } as Memory];
  assert.equal(ask('今年订单额多少', { glossary }), undefined);
});

test('两条同名定义指向同一列时不是分歧', () => {
  const glossary: Memory[] = [
    { id: 'g1', kind: 'glossary', title: '订单额', content: 'pay_cents 口径', createdAt: '', updatedAt: '' } as Memory,
    { id: 'g2', kind: 'glossary', title: '订单额', content: '即 pay_cents 汇总', createdAt: '', updatedAt: '' } as Memory,
  ];
  assert.equal(ask('今年订单额多少', { glossary }), undefined);
});

test('已定口径或问过的问题不再重复问', () => {
  const known: CaliberNote[] = [{ key: 'time:orders', term: '最近 30 天', label: '支付时间', table: 'orders', column: 'paid_at', source: 'session' }];
  assert.equal(ask('最近 30 天订单额趋势', { known }), undefined);
  assert.equal(ask('最近 30 天订单额趋势', { asked: ['time:orders'] }), undefined);
  // 展示用的说法变了（换个问法）也不算没问过：去重键必须稳定。
  assert.equal(ask('过去 30 天订单额趋势', { asked: ['time:orders'] }), undefined);
});

test('同义词命中也算命中词典', () => {
  const glossary: Memory[] = [
    { id: 'g1', kind: 'glossary', title: 'GMV', synonyms: ['订单额'], content: 'pay_cents', createdAt: '', updatedAt: '' } as Memory,
    { id: 'g2', kind: 'glossary', title: '成交额', synonyms: ['订单额'], content: 'goods_amount_cents', createdAt: '', updatedAt: '' } as Memory,
  ];
  assert.equal(ask('今年订单额多少', { glossary })?.kind, 'metric');
});

test('选定口径后得到能钉住列的记录', () => {
  const c = ask('最近 30 天订单额趋势')!;
  const paid = c.options.find((o) => o.column === 'paid_at')!;
  const note = caliberFromAnswer(c, { kind: 'choice', optionId: paid.id, remember: true }, c.options)!;
  assert.deepEqual(note, { key: c.key, term: c.term, label: '支付时间', kind: 'time', table: 'orders', column: 'paid_at', source: 'turn' });
  const text = caliberInstruction([note]);
  assert.ok(text.includes('orders.paid_at') && text.includes('口径：支付时间'), text);
});

test('自由输入成为口径，取消不改任何口径', () => {
  const c = ask('最近 30 天订单额趋势')!;
  const free = caliberFromAnswer(c, { kind: 'free_text', text: '按退款后净额', remember: false }, c.options)!;
  assert.equal(free.label, '按退款后净额');
  assert.equal(free.column, undefined, '自由输入没有物理列就是没有，不假装有');
  assert.equal(caliberFromAnswer(c, { kind: 'cancel' }, c.options), undefined);
  assert.equal(caliberFromAnswer(c, { kind: 'free_text', text: '   ', remember: false }, c.options), undefined);
  assert.equal(caliberFromAnswer(c, { kind: 'choice', optionId: 'col:orders.nope', remember: false }, c.options), undefined);
});

test('状态口径的说法带取值，模型与词典条目才抄得出同一个 WHERE', () => {
  const note: CaliberNote = { key: 'status:orders.status', term: '有效', label: '有效（含已支付）', kind: 'status', table: 'orders', column: 'status', values: ['paid', 'shipped'], source: 'turn' };
  const text = caliberInstruction([note]);
  assert.match(text, /orders\.status IN \('paid', 'shipped'\)/, text);
  // 只说「有效」等于让模型再猜一遍：取值就是这条口径的全部内容。
  assert.equal(text.includes('IN (\'paid\''), true);
});

test('词典口径能作为已定口径召回，来源标 memory', () => {
  const glossary: Memory[] = [{ id: 'g1', kind: 'glossary', title: '订单额', content: '按 pay_cents 统计支付金额', createdAt: '', updatedAt: '' } as Memory];
  const notes = calibersFromGlossary('今年订单额多少', glossary, columns);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].source, 'memory');
  assert.equal(notes[0].column, 'pay_cents');
});

test('词典写了口径但对不上任何列时不算已定口径', () => {
  const glossary: Memory[] = [{ id: 'g1', kind: 'glossary', title: '订单额', content: '扣除退款后的净额', createdAt: '', updatedAt: '' } as Memory];
  assert.equal(calibersFromGlossary('今年订单额多少', glossary, columns).length, 0);
});

test('没有列信息时什么都要不出来', () => {
  assert.equal(detectAmbiguity({ question: '最近 30 天订单额趋势', table: orders, columns: [] }), undefined);
  assert.equal(ask(''), undefined);
});
