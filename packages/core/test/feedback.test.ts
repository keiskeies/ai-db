import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWER_FEEDBACK_KINDS,
  FEEDBACK_QUESTION_TAG,
  FEEDBACK_SQL_MAX_CHARS,
  buildFeedbackAttachment,
  describeFeedbackAttachment,
  isAnswerFeedbackKind,
  redactSqlLiterals,
  summarizeFeedback,
  tablesInSql,
  type AnswerFeedback,
} from '../src/agent/feedback';

// C9 的验收②「勾选后明确显示将发送什么」只有脱敏本身可测才谈得上承诺：
// 界面列的清单与入库的内容都出自这里的同一批函数。

test('六类原因是闭合集合，未知值一律拒收', () => {
  assert.deepEqual([...ANSWER_FEEDBACK_KINDS], ['wrong_number', 'wrong_table', 'wrong_metric', 'sql_error', 'incomplete', 'other']);
  assert.equal(isAnswerFeedbackKind('wrong_number'), true);
  assert.equal(isAnswerFeedbackKind('great'), false);
  assert.equal(isAnswerFeedbackKind(undefined), false);
});

test('字符串常量与裸数字被打成 ?，标识符里的数字保持原样', () => {
  const red = redactSqlLiterals("SELECT amount_1 FROM shop.orders t2 WHERE customer = '李四' AND total > 100000 AND created_at >= '2026-11-01'");
  assert.doesNotMatch(red, /李四|100000|2026-11-01|'/, '数据字面值不该留下任何痕迹');
  assert.match(red, /amount_1/, '列名里的数字不能被误伤');
  assert.match(red, /\bt2\b/, '表别名里的数字不能被误伤');
  assert.match(red, /customer = \? AND total > \?/);
});

test('转义引号不吞掉后续 SQL', () => {
  const red = redactSqlLiterals("SELECT 1 FROM t WHERE a = 'it''s ok' AND b = 2");
  assert.equal(red, 'SELECT ? FROM t WHERE a = ? AND b = ?');
});

test('脱敏同时压掉换行，附带内容不会塞进整页 SQL', () => {
  const red = redactSqlLiterals('SELECT\n   a,\n   b\nFROM t\nWHERE x = 1');
  assert.equal(red, 'SELECT a, b FROM t WHERE x = ?');
});

test('表名抽取覆盖常见的读写语句', () => {
  assert.deepEqual(tablesInSql('SELECT * FROM orders o JOIN shop.users u ON 1=1'), ['orders', 'shop.users']);
  assert.deepEqual(tablesInSql('UPDATE orders SET a = ?'), ['orders']);
  assert.deepEqual(tablesInSql('INSERT INTO audit_log (a) VALUES (?)'), ['audit_log']);
  assert.deepEqual(tablesInSql('DELETE FROM cart WHERE uid = ?'), ['cart']);
});

test('未勾选时不存在附带内容：buildFeedbackAttachment 只在有 SQL 时由调用方构造', () => {
  const built = buildFeedbackAttachment({ sql: 'SELECT * FROM orders WHERE x = 1' });
  assert.equal(built.sql, 'SELECT * FROM orders WHERE x = ?');
  assert.deepEqual(built.tables, ['orders']);
});

test('schema 片段限制到 SQL 真涉及的表，并压住表数与列数', () => {
  const schema = [
    { table: 'orders', columns: Array.from({ length: 100 }, (_, i) => `c${i} int`) },
    { table: 'users', columns: ['id int'] },
    { table: 'secret_table', columns: ['token text'] },
  ];
  const built = buildFeedbackAttachment({
    sql: 'SELECT * FROM orders JOIN shop.users ON 1=1',
    schema,
    rowCount: 12.7,
    durationMs: 340.9,
  });
  assert.deepEqual(built.tables, ['orders', 'shop.users']);
  assert.deepEqual(
    built.schema?.map((entry) => entry.table),
    ['orders', 'users'],
    '没被 SQL 引用的表不进片段，schema 限定名要能对上裸名',
  );
  assert.equal(built.schema?.[0].columns.length, 80, '列清单有上限');
  assert.equal(built.rowCount, 12, '行数取整');
  assert.equal(built.durationMs, 340);
});

test('SQL 附带内容有硬长度上限', () => {
  const built = buildFeedbackAttachment({ sql: `SELECT ${'a,'.repeat(5000)} 1 FROM t` });
  assert.ok(built.sql.length <= FEEDBACK_SQL_MAX_CHARS, `实际 ${built.sql.length}`);
});

test('清单逐条说明将发送什么，而不是「附带相关信息」', () => {
  const lines = describeFeedbackAttachment(
    buildFeedbackAttachment({
      sql: 'SELECT * FROM orders WHERE x = 1',
      rowCount: 3,
      durationMs: 20,
      schema: [{ table: 'orders', columns: ['id int', 'amount int'] }],
    }),
  );
  assert.deepEqual(
    lines.map((line) => line.key),
    ['sql', 'tables', 'rowCount', 'durationMs', 'schema'],
  );
  const sqlLine = lines[0];
  assert.equal(sqlLine.key === 'sql' ? sqlLine.maxChars : 0, FEEDBACK_SQL_MAX_CHARS);
  const schemaLine = lines.find((line) => line.key === 'schema');
  assert.ok(schemaLine && schemaLine.key === 'schema' && schemaLine.tables[0].columnCount === 2);
});

test('汇总只数条数与类型，不带任何内容', () => {
  const rows: AnswerFeedback[] = [
    { id: '1', connectionId: 'c', question: 'q1', kind: 'wrong_number', createdAt: 'x' },
    { id: '2', connectionId: 'c', question: 'q2', kind: 'sql_error', createdAt: 'x' },
    { id: '3', connectionId: 'c', question: 'q3', kind: 'sql_error', convertedQuestionId: 'q-3', createdAt: 'x' },
  ];
  assert.deepEqual(summarizeFeedback(rows), { total: 3, byKind: { wrong_number: 1, sql_error: 2 }, unconverted: 2 });
});

test('转出来的评测题带来源标记', () => {
  assert.equal(FEEDBACK_QUESTION_TAG, '来自反馈');
});
