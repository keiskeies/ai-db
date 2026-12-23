import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyStatement, validatePipelineSpec } from '../src/index';

// db.query 是「取数」步骤（risk: read）。定义期校验必须拦住会写库的 SQL，
// 否则只要连接不是 readonly，连试运行（previewOnly）也会把 DELETE/DROP 真正执行。
const querySpec = (sql: string) => ({
  version: 1,
  steps: [{ id: 'fetch', type: 'db.query', with: { connectionId: 'c1', sql } }],
});

test('db.query 定义期拒绝写语句（DELETE/UPDATE/DROP/INSERT）', () => {
  for (const sql of ['DELETE FROM t', 'UPDATE t SET a = 1 WHERE id = 1', 'DROP TABLE t', 'INSERT INTO t VALUES (1)', 'TRUNCATE TABLE t']) {
    const issues = validatePipelineSpec(querySpec(sql));
    assert.ok(issues.some((issue) => /只能执行只读 SQL/.test(issue.message)), `${sql} 应被拒绝：${JSON.stringify(issues)}`);
  }
});

test('db.query 定义期拒绝 CTE 内写与带锁/写入的 SELECT', () => {
  for (const sql of ['WITH x AS (SELECT 1) DELETE FROM t', 'SELECT * FROM t FOR UPDATE', 'SELECT * INTO t2 FROM t', 'PRAGMA journal_mode = WAL']) {
    const issues = validatePipelineSpec(querySpec(sql));
    assert.ok(issues.some((issue) => /只能执行只读 SQL/.test(issue.message)), `${sql} 应被拒绝`);
  }
});

test('db.query 定义期放行只读查询与绑定占位符', () => {
  for (const sql of [
    'SELECT 1',
    'SELECT id FROM t WHERE dt = \'{{ params.day }}\'',
    'SELECT id FROM t WHERE id = {{ params.id }}',
    'WITH x AS (SELECT 1 AS n) SELECT * FROM x',
    'SHOW TABLES',
    'DESCRIBE t',
    'EXPLAIN SELECT 1',
  ]) {
    assert.deepEqual(validatePipelineSpec(querySpec(sql)), [], `${sql} 应放行`);
  }
});

test('db.query 多语句里只要有一条写语句就拒绝', () => {
  const issues = validatePipelineSpec(querySpec('SELECT 1; DELETE FROM t'));
  assert.ok(issues.some((issue) => /只能执行只读 SQL/.test(issue.message)));
  assert.equal(classifyStatement('SELECT 1').kind, 'read');
});

test('绑定占位符被替换后不会误报非只读', () => {
  const issues = validatePipelineSpec(querySpec('SELECT * FROM t WHERE note = \'{{ state.max }}\' AND id > {{ params.min }}'));
  assert.deepEqual(issues, []);
});

test('db.query 只读校验按连接方言拆分：PG 美元引用里的分号不误报', () => {
  const sql = 'SELECT $$a;b$$ AS body, $tag$x;y$tag$ AS other';
  assert.deepEqual(validatePipelineSpec(querySpec(sql), { engine: 'postgresql' }), []);
  assert.deepEqual(validatePipelineSpec(querySpec(sql), { engineFor: (id) => (id === 'c1' ? 'postgresql' : undefined) }), []);
});

test('db.query 只读校验按连接方言拆分：MySQL 反斜杠转义字符串不误报', () => {
  const sql = "SELECT 'it\\'s;ok' AS label";
  assert.deepEqual(validatePipelineSpec(querySpec(sql), { engine: 'mysql' }), []);
  assert.deepEqual(validatePipelineSpec(querySpec(sql), { engineFor: () => 'mysql' }), []);
});

test('db.query 方言透传后仍然拦住真实写语句', () => {
  for (const engine of ['postgresql', 'mysql'] as const) {
    const issues = validatePipelineSpec(querySpec('SELECT 1; DROP TABLE t'), { engine });
    assert.ok(issues.some((issue) => /只能执行只读 SQL/.test(issue.message)), `${engine} 应拒绝`);
  }
});

test('db.query 多步按各自连接的方言校验（engineFor 优先于 engine）', () => {
  const spec = {
    version: 1,
    steps: [
      { id: 'pg', type: 'db.query', with: { connectionId: 'c1', sql: 'SELECT $$a;b$$ AS x' } },
      { id: 'my', type: 'db.query', with: { connectionId: 'c2', sql: "SELECT 'it\\'s;ok' AS x" } },
    ],
  };
  const engines: Record<string, 'postgresql' | 'mysql'> = { c1: 'postgresql', c2: 'mysql' };
  assert.deepEqual(validatePipelineSpec(spec, { engineFor: (id) => engines[id] }), []);
  // 没有 engineFor 时退回统一 engine：第二句 MySQL 转义串会被标准 SQL 误拆，说明必须按连接取方言。
  assert.ok(validatePipelineSpec(spec, { engine: 'postgresql' }).length > 0);
});
