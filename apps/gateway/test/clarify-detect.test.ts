import test from 'node:test';
import assert from 'node:assert/strict';
import {
  caliberFromAnswer,
  calibersFromGlossary,
  visibleColumns,
  type AgentRunInput,
  type CaliberNote,
  type ColumnInfo,
  type ConnectionConfig,
  type DatabaseSchema,
  type Memory,
  type TableInfo,
  type ToolCall,
} from '@aidb/core';
import { caliberGlossaryCandidate, detectTurnClarification, type TurnClarifyInput } from '../src/features/clarifyDetect';

// docs/28 C2 的宿主侧判定：core 的纯函数只吃「表 + 列 + 取值」，
// 而这三样只有网关拿得到。这里锁的正是凑数据这一段：什么时候值得探一次库、
// 什么时候必须闭嘴，以及探不到取值时绝不编一个候选出来。

const column = (name: string, type = 'varchar'): ColumnInfo => ({ name, type, nullable: false, primaryKey: false });

const orders: TableInfo = {
  name: 'orders',
  type: 'table',
  columns: [column('id'), column('status'), column('pay_cents', 'int'), column('goods_amount_cents', 'int'), column('created_at', 'datetime'), column('paid_at', 'datetime'), column('shipped_at', 'datetime')],
};

const schemas: DatabaseSchema[] = [{ name: 'shop', tables: [orders] }];

const conn = { id: 'conn-1', name: 'shop', engine: 'sqlite', database: 'shop', readonly: true } as unknown as ConnectionConfig;

function runInput(userText: string): AgentRunInput {
  return { sessionId: 's-1', userText, mode: 'readonly', context: { locale: 'zh' } } as unknown as AgentRunInput;
}

const sqlCall = (sql: string, name = 'run_sql'): ToolCall => ({ id: `call-${name}`, name, args: { sql } });

/** 只实现 probeStatusValues 用到的那一个方法：返回给定取值，或按需抛错。 */
function fakeManager(values: string[] | 'throw', log: string[] = []) {
  return {
    query: async (_connectionId: string, sql: string) => {
      log.push(sql);
      if (values === 'throw') throw new Error('表不存在');
      return { sets: [{ rows: values.map((value) => [value, 10]) }] };
    },
  } as unknown as TurnClarifyInput['manager'];
}

function detect(overrides: Partial<TurnClarifyInput> & { userText?: string; calls?: ToolCall[] } = {}) {
  const { userText = '最近 30 天订单额趋势', calls = [sqlCall('SELECT COUNT(*) FROM orders WHERE created_at >= ?')], ...rest } = overrides;
  return detectTurnClarification({
    input: runInput(userText),
    calls,
    conn,
    schemas,
    manager: fakeManager([]),
    statusValues: new Map(),
    ...rest,
  } as TurnClarifyInput);
}

test('SQL 锁定的表优先：按模型真正 FROM 的表问时间口径', async () => {
  const card = await detect();
  assert.ok(card, '多个时间列 + 相对时间说法应该出卡');
  assert.equal(card!.kind, 'time');
  assert.equal(card!.key, 'time:orders');
  assert.ok(card!.options.every((option) => option.table === 'orders'));
  assert.ok(card!.options.length <= 3, '候选不超过 3 个');
  assert.ok(card!.options.every((option) => option.label && !option.label.includes('_at')), `候选要说人话，不能甩列名：${card!.options.map((o) => o.label).join(' / ')}`);
});

test('写操作不澄清：那是 C1 审批的地盘', async () => {
  assert.equal(await detect({ calls: [sqlCall('DELETE FROM orders WHERE id = 1')] }), undefined);
  // 只读语句混着一条写语句：整体放弃，否则「带口径重写」会重写出写语句
  assert.equal(await detect({ calls: [sqlCall('SELECT COUNT(*) FROM orders'), sqlCall('UPDATE orders SET status = ?')] }), undefined);
});

test('非取数工具不澄清，没有工具调用也不澄清', async () => {
  assert.equal(await detect({ calls: [sqlCall('SELECT 1', 'export_csv')] }), undefined);
  assert.equal(await detect({ calls: [] }), undefined);
});

test('没有连接或没有结构就不问：问口径没有落脚点', async () => {
  assert.equal(await detect({ conn: undefined }), undefined);
  assert.equal(await detect({ schemas: [] }), undefined);
  assert.equal(await detect({ conn: { id: 'c', engine: 'mongodb' } as unknown as ConnectionConfig }), undefined);
});

test('状态取值探到了才问取值，并按连接/表/列缓存一次', async () => {
  const log: string[] = [];
  const manager = fakeManager(['paid', 'shipped', 'completed', 'cancelled'], log);
  const statusValues = new Map<string, string[]>();
  const card = await detect({ userText: '有效订单有多少', calls: [sqlCall('SELECT COUNT(*) FROM orders')], manager, statusValues });
  assert.ok(card, '拿到真实取值就该问「有效」算哪些');
  assert.equal(card!.kind, 'status');
  assert.ok(card!.options.some((option) => option.values?.includes('paid')));
  assert.equal(log.length, 1, `只该探一次库：${log.join(' | ')}`);

  // 同一回合第二次模型往返：取值已在缓存里，不该再扫一遍表
  await detect({ userText: '有效订单有多少', calls: [sqlCall('SELECT COUNT(*) FROM orders')], manager, statusValues });
  assert.equal(log.length, 1, '状态取值必须复用缓存');
  assert.match(log[0], /GROUP BY/i);
  assert.match(log[0], /LIMIT/i, '探查要封顶，不能让人等一次全表扫');
});

test('探查失败就闭嘴：没有取值不许猜「有效」是什么意思', async () => {
  const log: string[] = [];
  const card = await detect({ userText: '有效订单有多少', calls: [sqlCall('SELECT COUNT(*) FROM orders')], manager: fakeManager('throw', log), statusValues: new Map() });
  assert.equal(card, undefined, '探不到取值就不能出 status 卡');
  assert.equal(log.length, 1, '失败也要缓存，否则每步都重试一次慢查询');
});

test('词典里已登记的口径压住卡片，并写回会话口径供提示词使用', async () => {
  const known: TurnClarifyInput['known'] = [];
  const glossary: Memory[] = [{ id: 'g1', kind: 'glossary', title: '订单额', content: '「订单额」按支付金额统计，取 orders.pay_cents。', synonyms: [], tags: ['caliber'], scopeType: 'database', scopeKey: 'conn-1/shop', importance: 1, confidence: 1, createdAt: '', updatedAt: '' } as unknown as Memory];
  const card = await detect({ userText: '最近 30 天订单额趋势', glossary, known });
  assert.equal(card, undefined, '用户已经写过定义，不能再拿时间口径去问一遍');
  assert.ok(known?.some((note) => note.term === '订单额' && note.column === 'pay_cents' && note.source === 'memory'), '召回到的口径要写回 known，模型才看得到');
});

test('已定过的口径不会换个问法又问一遍', async () => {
  const note = caliberFromAnswer(
    { id: 'x', kind: 'time', key: 'time:orders', term: '订单额', question: '', options: [], allowFreeText: false },
    { kind: 'choice', optionId: 'col:orders.paid_at', remember: false },
    [{ id: 'col:orders.paid_at', label: '支付时间', detail: 'orders.paid_at', table: 'orders', column: 'paid_at' }],
  )!;
  assert.equal(await detect({ known: [note] }), undefined);
});

test('表定不下来时不问：交给正常流程追问是哪张表', async () => {
  const schemasTwo: DatabaseSchema[] = [{ name: 'shop', tables: [orders, { name: 'users', type: 'table', columns: [column('id')] }] }];
  assert.equal(await detect({ userText: '随便看看', calls: [sqlCall('SELECT 1')], schemas: schemasTwo }), undefined);
});

test('词典候选必须写出物理列，否则登记了一条执行不了的定义', () => {
  const withColumn = caliberGlossaryCandidate({ key: 'time:orders', term: '销量', label: '支付时间', table: 'orders', column: 'paid_at', kind: 'time', source: 'turn' });
  assert.equal(withColumn?.kind, 'glossary');
  assert.equal(withColumn?.title, '销量');
  assert.match(withColumn!.content, /orders\.paid_at/);
  assert.deepEqual(withColumn?.tags, ['caliber', 'caliber-kind:time']);

  const freeText = caliberGlossaryCandidate({ key: 'metric:x', term: '净额', label: '按退款后净额算', kind: 'metric', source: 'turn' });
  assert.equal(freeText?.content, '「净额」按 按退款后净额算 统计。');
  assert.equal(freeText!.content.includes('orders'), false, '人没指表就不能凭空写出表名');

  assert.equal(caliberGlossaryCandidate({ key: 'k', term: '   ', label: 'x', source: 'turn' }), undefined, '没有术语就别登记');
});

test('登记 → 召回完整往返：状态口径的取值与类别都要读得回来', () => {
  // 状态口径的执行依据是取值，不是列：新会话里召回的口径若丢了 values，
  // planner 没法写 WHERE，却照旧在回答里亮「口径」——查出一张没过滤的全量表还盖了假背书。
  const note: CaliberNote = {
    key: 'status:orders.status', term: '有效', label: '有效（paid/shipped/delivered/completed）',
    kind: 'status', table: 'orders', column: 'status', values: ['paid', 'shipped', 'delivered', 'completed'], source: 'turn',
  };
  const candidate = caliberGlossaryCandidate(note)!;
  const memory = { id: 'g1', kind: 'glossary', title: candidate.title, content: candidate.content, synonyms: candidate.synonyms, tags: candidate.tags, scopeType: 'database', scopeKey: 'conn-1/shop', importance: 1, confidence: 1, createdAt: '', updatedAt: '' } as unknown as Memory;
  const [recalled] = calibersFromGlossary('有效订单有多少', [memory], visibleColumns(orders, undefined));
  assert.ok(recalled, '登记的口径必须能被下一句召回');
  assert.equal(recalled.kind, 'status', '类别丢了就钉不进 WHERE');
  assert.equal(recalled.column, 'status');
  assert.deepEqual(recalled.values, ['paid', 'shipped', 'delivered', 'completed'], '取值是状态口径的全部内容，丢一个口径就变了');
  assert.equal(recalled.source, 'memory');
});

test('手写的词典条目（无类别标签）按列与取值推断，推不出来按 metric', () => {
  const status = { id: 'g1', kind: 'glossary', title: '有效', content: '有效订单：status IN (paid, shipped)', createdAt: '', updatedAt: '' } as unknown as Memory;
  const [note] = calibersFromGlossary('有效订单有多少', [status], visibleColumns(orders, undefined));
  assert.equal(note?.kind, 'status', '带取值的条目就是取值口径');
  assert.deepEqual(note.values, ['paid', 'shipped']);
  const plain = { id: 'g2', kind: 'glossary', title: '订单额', content: '按 pay_cents 统计', createdAt: '', updatedAt: '' } as unknown as Memory;
  assert.equal(calibersFromGlossary('订单额多少', [plain], visibleColumns(orders, undefined))[0]?.kind, 'metric');
});

test('召回的状态口径压住新会话的澄清卡', async () => {
  const note: CaliberNote = { key: 'status:orders.status', term: '有效', label: '有效（paid/shipped）', kind: 'status', table: 'orders', column: 'status', values: ['paid', 'shipped'], source: 'turn' };
  const candidate = caliberGlossaryCandidate(note)!;
  const glossary: Memory[] = [{ id: 'g1', kind: 'glossary', title: candidate.title, content: candidate.content, synonyms: candidate.synonyms, tags: candidate.tags, scopeType: 'database', scopeKey: 'conn-1/shop', importance: 1, confidence: 1, createdAt: '', updatedAt: '' } as unknown as Memory];
  // 取值探查为空也要压住：召回的取值本身就是证据，再要求探库等于把已答过的问题换个门要一遍。
  const card = await detect({ userText: '有效订单有多少', calls: [sqlCall('SELECT COUNT(*) FROM orders')], glossary, known: [], manager: fakeManager([], []), statusValues: new Map() });
  assert.equal(card, undefined, '新会话召回即视为已定口径，不再问第二遍');
});

test('结构化工具没有 SQL，也按 args.table 找到落脚点', async () => {
  const card = await detect({
    userText: '最近 30 天订单额趋势',
    calls: [{ id: 'c1', name: 'query_structured', args: { table: 'orders', metrics: ['count'] } }],
  });
  assert.ok(card, `结构化工具同样会算错时间口径，该问：${JSON.stringify(card)}`);
  assert.equal(card!.kind, 'time');
  assert.ok(card!.options.every((option) => option.table === 'orders'));
});
