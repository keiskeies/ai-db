import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareBenchRuns,
  findStaleBenchQuestions,
  hashBenchResult,
  normalizeBenchQuestions,
  parseBenchQuestions,
  resolveBenchFailure,
  serializeBenchQuestions,
  summarizeBenchRun,
  type BenchQuestion,
  type BenchRunItem,
} from '../src/agent/bench';

// C4 的判定内核必须在 core：页面上的绿灯和 accuracy-bench 脚本的通过率
// 一旦是两套口径，用户看到的「准确率」就没有意义了。

test('结果指纹与行序无关，但值不同就不同', () => {
  const a = hashBenchResult([[1, 'x'], [2, 'y']]);
  const b = hashBenchResult([[2, 'y'], [1, 'x']]);
  assert.equal(a, b, '没有 ORDER BY 的查询不保证顺序，不能判成口径错');
  assert.notEqual(a, hashBenchResult([[1, 'x'], [2, 'z']]));
});

test('结果指纹按列名对齐对象行，数字精度与日期形式被规范化', () => {
  assert.equal(hashBenchResult([{ n: 1, s: 'a' }]), hashBenchResult([{ s: 'a', n: 1 }]));
  assert.equal(hashBenchResult([[1.5]]), hashBenchResult([['1.500000']]));
  assert.equal(hashBenchResult([[new Date('2026-01-02T03:04:05Z')]]), hashBenchResult([['2026-01-02T03:04:05.000Z']]));
  assert.equal(hashBenchResult([[null]]), hashBenchResult([[]]), 'null 与缺列都是空单元格');
});

test('跑通且指纹一致 → 通过', () => {
  assert.equal(resolveBenchFailure({ hasSql: true, executable: true, resultHash: 'aaaa1111', expectedResultHash: 'aaaa1111' }), undefined);
});

test('没跑 SQL 也没回答 → no_answer；没跑 SQL 但正面回答了 → 通过', () => {
  assert.equal(resolveBenchFailure({ hasSql: false, answered: false })?.kind, 'no_answer');
  assert.equal(resolveBenchFailure({ hasSql: false, answered: true }), undefined);
});

test('报错分类：超时 / 选错表 / 选错列 / 语法错各归各家', () => {
  const schema = { schemaTables: ['orders', 'users'], schemaColumns: ['orders.id', 'orders.status'] };
  assert.equal(resolveBenchFailure({ hasSql: true, executable: false, error: 'Query timeout of 30000ms exceeded', ...schema })?.kind, 'timeout');
  assert.equal(
    resolveBenchFailure({ hasSql: true, executable: false, error: "Table 'orders' doesn't exist", tablesUsed: ['orders'], ...schema })?.kind,
    'table_missing',
  );
  assert.equal(
    resolveBenchFailure({ hasSql: true, executable: false, error: "Unknown column 'amount'", tablesUsed: ['orders'], ...schema })?.kind,
    'column_missing',
  );
  const syntax = resolveBenchFailure({ hasSql: true, executable: false, error: 'You have an error in your SQL syntax near GROUP', ...schema });
  assert.equal(syntax?.kind, 'not_executable');
  assert.match(syntax?.reason ?? '', /SQL 执行失败/);
});

test('选错表的判定不依赖报错措辞：实际用到的表不在 schema 里就算', () => {
  const hit = resolveBenchFailure({
    hasSql: true,
    executable: false,
    error: 'nope',
    tablesUsed: ['order_items'],
    schemaTables: ['orders'],
  });
  assert.equal(hit?.kind, 'table_missing');
  assert.match(hit?.reason ?? '', /order_items/);
});

test('结果不一致与漏用期望表都算 result_mismatch，并说明差在哪', () => {
  const mismatch = resolveBenchFailure({ hasSql: true, executable: true, resultHash: 'aaaa1111', expectedResultHash: 'bbbb2222' });
  assert.equal(mismatch?.kind, 'result_mismatch');
  const missingTable = resolveBenchFailure({
    hasSql: true,
    executable: true,
    tablesUsed: ['users'],
    tablesExpected: ['orders', 'users'],
  });
  assert.equal(missingTable?.kind, 'result_mismatch');
  assert.match(missingTable?.reason ?? '', /orders/);
});

test('设了期望指纹但没拿到结果集，不算通过', () => {
  assert.equal(resolveBenchFailure({ hasSql: true, executable: true, expectedResultHash: 'aaaa1111' })?.kind, 'result_mismatch');
});

test('schema 漂移：表没了、列没了、库改名的限定引用都要标出来', () => {
  const schema = { tables: [{ name: 'orders', columns: [{ name: 'id' }, { name: 'status' }] }] };
  const questions: BenchQuestion[] = [
    { id: 'ok', question: '订单数', expectedSql: 'SELECT COUNT(*) FROM orders' },
    { id: 'bare', question: '老表', expectedSql: 'SELECT id FROM archives' },
    { id: 'col', question: '错列', expectedSql: 'SELECT orders.total_cents FROM orders' },
    { id: 'qualified', question: '跨库写法', expectedSql: 'SELECT id FROM shop2.orders' },
    { id: 'nosql', question: '只有问题没有参考答案' },
  ];
  const issues = findStaleBenchQuestions(questions, schema);
  const byId = new Map(issues.map((issue) => [issue.questionId, issue]));
  assert.equal(byId.has('ok'), false, '现状能跑的题不该打扰用户');
  assert.deepEqual(byId.get('bare')?.missingTables, ['archives']);
  assert.deepEqual(byId.get('col')?.missingColumns, ['orders.total_cents']);
  assert.equal(byId.has('qualified'), false, 'schema.orders 这种限定名只要表在就不误报');
  assert.equal(byId.has('nosql'), false);
});

test('没有 schema 时漂移检查整体沉默，不把题目全标红', () => {
  assert.deepEqual(findStaleBenchQuestions([{ id: 'a', question: 'q', expectedSql: 'SELECT 1 FROM whatever' }], undefined), []);
});

test('通过率、失败分布与均耗时', () => {
  const items: BenchRunItem[] = [
    { questionId: 'a', question: 'A', ok: true, durationMs: 100 },
    { questionId: 'b', question: 'B', ok: false, failure: 'table_missing', durationMs: 300 },
    { questionId: 'c', question: 'C', ok: false, failure: 'table_missing', durationMs: 200 },
    { questionId: 'd', question: 'D', ok: false, failure: 'timeout', durationMs: 400 },
  ];
  const summary = summarizeBenchRun(items);
  assert.deepEqual(
    { total: summary.total, passed: summary.passed, failed: summary.failed, passRate: summary.passRate, avgDurationMs: summary.avgDurationMs },
    { total: 4, passed: 1, failed: 3, passRate: 25, avgDurationMs: 250 },
  );
  assert.deepEqual(summary.byKind, { table_missing: 2, timeout: 1 });
  assert.equal(summarizeBenchRun([]).passRate, 0, '空题集不能算 100%');
});

test('与上次对比只认通过↔失败，新增题目不算回归', () => {
  const previous: BenchRunItem[] = [
    { questionId: 'a', question: 'A', ok: true, durationMs: 1 },
    { questionId: 'b', question: 'B', ok: false, failure: 'timeout', durationMs: 1 },
  ];
  const next: BenchRunItem[] = [
    { questionId: 'a', question: 'A', ok: false, failure: 'not_executable', durationMs: 1 },
    { questionId: 'b', question: 'B', ok: true, durationMs: 1 },
    { questionId: 'c', question: 'C', ok: true, durationMs: 1 },
  ];
  const diff = compareBenchRuns(previous, next);
  assert.deepEqual(diff.improved, ['b']);
  assert.deepEqual(diff.regressed, ['a']);
  // 通过率差只按共同题目（a、b）算：一升一降正好抵掉，新增的 c 不参与。
  // 整次运行的通过率会随题目增删漂移，拿来当回归门会误报。
  assert.deepEqual({ compared: diff.compared, passRateDelta: diff.passRateDelta }, { compared: 2, passRateDelta: 0 });
  const lifted = compareBenchRuns(
    [
      { questionId: 'a', question: 'A', ok: false, durationMs: 1 },
      { questionId: 'b', question: 'B', ok: false, durationMs: 1 },
    ],
    [
      { questionId: 'a', question: 'A', ok: true, durationMs: 1 },
      { questionId: 'b', question: 'B', ok: true, durationMs: 1 },
    ],
  );
  assert.deepEqual({ compared: lifted.compared, passRateDelta: lifted.passRateDelta }, { compared: 2, passRateDelta: 100 });
  assert.equal(compareBenchRuns([], []).passRateDelta, 0);
});

test('导入兼容旧脚本题集格式（q / tables），并补齐 id 与去重', () => {
  const parsed = parseBenchQuestions(JSON.stringify([{ q: '每天订单量', tables: 'orders' }, { id: 'x', question: '按月', tags: ['趋势'] }, { question: '  ' }]));
  assert.equal(parsed.error, undefined);
  assert.deepEqual(
    parsed.questions.map((item) => ({ id: item.id, question: item.question, tables: item.expectedTables, tags: item.tags })),
    [
      { id: 'q1', question: '每天订单量', tables: ['orders'], tags: undefined },
      { id: 'x', question: '按月', tables: undefined, tags: ['趋势'] },
    ],
  );
});

test('导入的错误要说清楚：坏 JSON、结构不对、没有可用题目', () => {
  assert.match(parseBenchQuestions('{').error ?? '', /JSON 解析失败/);
  assert.match(parseBenchQuestions('{"foo":1}').error ?? '', /questions/);
  assert.match(parseBenchQuestions('[{"foo":1}]').error ?? '', /question/);
});

test('导出后再导入得到同一套题目（往返一致）', () => {
  const questions: BenchQuestion[] = [
    { id: 'a', question: '每天订单量', expectedSql: 'SELECT 1', expectedResultHash: 'aaaa1111', expectedTables: ['orders'], tags: ['核心'], notes: '口径按天' },
  ];
  const round = normalizeBenchQuestions(JSON.parse(serializeBenchQuestions(questions)));
  assert.deepEqual(round, questions);
});

test('期望指纹只在形状对的时候保留，避免手改坏一道题就永久跑不过', () => {
  const [kept] = normalizeBenchQuestions([{ question: 'a', expectedResultHash: 'AAAA1111' }, { question: 'b', expectedResultHash: 'not-a-hash' }]);
  assert.equal(kept?.expectedResultHash, 'aaaa1111');
  assert.equal(normalizeBenchQuestions([{ question: 'b', expectedResultHash: 'not-a-hash' }])[0]?.expectedResultHash, undefined);
});
