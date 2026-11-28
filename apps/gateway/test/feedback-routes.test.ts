import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import type { AnswerFeedback, BenchQuestion, ConnectionConfig } from '@aidb/core';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';

/**
 * 反馈闭环的三条验收（docs/28 C9）在接口层的落点：
 * ① 提交只需要 question + kind（界面两次点击），其余全是可选；
 * ② 默认不附带任何数据，勾了也只留服务端脱敏后的形状；
 * ③ 一键转评测题保留来源会话链接，且同一反馈不会转出两道题。
 * 另外钉住：反馈与题干不进审计、遥测只带类型标签。
 */

const home = mkdtempSync(join(tmpdir(), 'aidb-feedback-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });

const TOKEN = 'feedback-route-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'feedback-route-secret',
  token: TOKEN,
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});
await listenRandom(gateway.server);
const base = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };

after(async () => {
  await gateway.close();
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* Windows 上 SQLite 句柄释放有延迟 */
  }
});

async function api<T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}/api${path}`, { headers, ...init });
  const body = (await response.json().catch(() => ({}))) as T;
  return { status: response.status, body };
}

let demo: ConnectionConfig;
const post = (path: string, payload: Record<string, unknown>) => api(path, { method: 'POST', body: JSON.stringify(payload) });

test('准备：demo 连接存在且反馈区干净', async () => {
  const boot = await api<{ connections: ConnectionConfig[] }>('/bootstrap');
  demo = boot.body.connections.find((item) => item.engine === 'sqlite')!;
  assert.ok(demo, 'demo 连接存在');
  await api('/bench/reset', { method: 'POST', body: JSON.stringify({ connectionId: demo.id }) });
  const list = await api<{ feedback: unknown[]; unconverted: number }>(`/feedback?connectionId=${demo.id}`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.feedback, []);
  assert.equal(list.body.unconverted, 0);
});

test('验收①：只带 question + kind 就能提交，不需要任何附加材料', async () => {
  const res = await post('/feedback', { connectionId: demo.id, question: '11 月订单总额是多少？', kind: 'wrong_number' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const row = res.body.feedback as AnswerFeedback;
  assert.equal(row.question, '11 月订单总额是多少？');
  assert.equal(row.kind, 'wrong_number');
  assert.equal(row.attachment, undefined, '没勾选就不该有任何附带内容');
  assert.equal(res.body.unconverted, 1);
});

test('kind 不在六类之内直接拒收，缺 question 也拒收', async () => {
  const bad = await post('/feedback', { connectionId: demo.id, question: 'q', kind: 'awesome' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body?.error?.code, 'INVALID_INPUT');
  const empty = await post('/feedback', { connectionId: demo.id, question: '   ', kind: 'other' });
  assert.equal(empty.status, 400);
});

test('验收②：attach=false 时即使传来 SQL 也不落库', async () => {
  await post('/feedback', {
    connectionId: demo.id,
    question: '客户排名',
    kind: 'wrong_table',
    attach: false,
    attachment: { sql: "SELECT * FROM customers WHERE name = '张三'", tables: ['customers'] },
  });
  const list = await api<{ feedback: AnswerFeedback[] }>(`/feedback?connectionId=${demo.id}`);
  const row = list.body.feedback.find((item) => item.question === '客户排名');
  assert.ok(row, '反馈应已落库');
  assert.equal(row.attachment, undefined, '未勾选时服务端不得凭客户端字段造出附带内容');
});

test('验收②续：勾选后由服务端重新脱敏，字面值与行值一概不留', async () => {
  const res = await post('/feedback', {
    connectionId: demo.id,
    question: '华东区退货率',
    kind: 'wrong_metric',
    sessionId: 'sess-42',
    attach: true,
    attachment: {
      // 客户端就算偷懒传了原文，入库也必须是被 redact 过的那份
      sql: "SELECT region, count(*) FROM orders o JOIN refunds r ON 1=1 WHERE region = '华东' AND amount > 100000",
      tables: ['orders'],
      rowCount: 7,
      durationMs: 123,
      schema: [
        { table: 'orders', columns: ['id integer', 'amount numeric'] },
        { table: 'salaries', columns: ['base numeric'] },
      ],
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const att = res.body.feedback.attachment;
  assert.ok(att, '勾选后应有附带内容');
  assert.doesNotMatch(JSON.stringify(att), /华东|100000/, '数据字面值必须被替换');
  assert.match(att.sql, /region = \? AND amount > \?/);
  assert.deepEqual(att.tables, ['orders', 'refunds'], '表清单 = 客户端给的 + SQL 真引用的');
  assert.deepEqual(
    att.schema.map((entry: { table: string }) => entry.table),
    ['orders'],
    'schema 片段只取涉及的表',
  );
  assert.equal(att.rowCount, 7);
});

test('验收③：一键转评测题带来源标记与会话链接', async () => {
  const added = await post('/feedback', {
    connectionId: demo.id,
    question: '本月新客数',
    kind: 'sql_error',
    sessionId: 'sess-777',
    messageId: 'msg-1',
  });
  const id = (added.body.feedback as AnswerFeedback).id;
  const res = await post('/feedback/convert', { connectionId: demo.id, id });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const question = res.body.question as BenchQuestion;
  assert.equal(question.question, '本月新客数', '题干沿用被报告的问题');
  assert.ok(question.tags?.includes('来自反馈'), '题面上要能看出来源');
  assert.match(String(question.notes), /sess-777/, '来源会话链接写进备注');
  assert.ok(!question.expectedSql, '脱敏后的 SQL 不能当参考答案');
  const list = await api<{ questions: BenchQuestion[] }>(`/bench/questions?connectionId=${demo.id}`);
  assert.ok(list.body.questions.some((item) => item.id === question.id), '转换后题集立即可见');
  const refreshed = await api<{ feedback: AnswerFeedback[] }>(`/feedback?connectionId=${demo.id}`);
  assert.equal(refreshed.body.feedback.find((item) => item.id === id)?.convertedQuestionId, question.id);
});

test('验收③续：同一反馈重复转换不会多出第二道题', async () => {
  const added = await post('/feedback', { connectionId: demo.id, question: '复购率怎么算', kind: 'incomplete', sessionId: 'sess-9' });
  const id = (added.body.feedback as AnswerFeedback).id;
  const first = await post('/feedback/convert', { connectionId: demo.id, id });
  const second = await post('/feedback/convert', { connectionId: demo.id, id });
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicated, true);
  assert.equal(second.body.question, null);
  const list = await api<{ questions: BenchQuestion[] }>(`/bench/questions?connectionId=${demo.id}`);
  const hits = list.body.questions.filter((item) => item.question === '复购率怎么算');
  assert.equal(hits.length, 1, '同一道翻车记录只能变一道题');
  assert.equal(hits[0].id, (first.body.question as BenchQuestion).id);
});

test('unconverted=1 只列还没转的，count 与之一致', async () => {
  const list = await api<{ feedback: AnswerFeedback[]; unconverted: number }>(`/feedback?connectionId=${demo.id}&unconverted=1`);
  assert.ok(list.body.feedback.length);
  assert.ok(list.body.feedback.every((item) => !item.convertedQuestionId));
  assert.equal(list.body.unconverted, list.body.feedback.length);
});

test('删除只清本 scope 的反馈', async () => {
  const added = await post('/feedback', { connectionId: demo.id, question: '待删除的一条', kind: 'other' });
  const id = (added.body.feedback as AnswerFeedback).id;
  const res = await post('/feedback/delete', { connectionId: demo.id, ids: [id, 'not-exist'] });
  assert.equal(res.status, 200);
  assert.equal(res.body.deleted, 1);
  assert.ok(!res.body.feedback.some((item: AnswerFeedback) => item.id === id));
});

test('反馈不进审计正文；遥测只带 rating 与原因标签', async () => {
  const audit = await api<{ entries: Array<{ tool?: string; sql?: string; meta?: Record<string, unknown> }> }>(
    `/audit?connectionId=${demo.id}&limit=200`,
  );
  assert.ok(!audit.body.entries.some((entry) => entry.tool === 'feedback' || String(entry.sql ?? '').includes('反馈')), '反馈没有碰库，不该出现在审计里');
  const tele = await api<{ events?: Array<Record<string, unknown>> }>('/telemetry');
  const events = (tele.body.events ?? []).filter((item) => item.type === 'answer_feedback');
  assert.ok(events.length, '提交反馈应记一条本地遥测事件');
  for (const event of events) {
    const fields = Object.keys(event).filter((key) => key !== 'type' && key !== 'ts').sort();
    assert.deepEqual(fields, ['rating', 'reasonTag'], '遥测只允许类型标签，题干与 SQL 一概不进事件');
  }
  assert.ok(!JSON.stringify(events).includes('本月新客数'), '事件里不得出现题干');
});

test('清空评测区把待评测一起清掉，不留转不出去的孤儿反馈', async () => {
  await post('/feedback', { connectionId: demo.id, question: '孤儿反馈', kind: 'other' });
  const res = await api<{ questions: number; runs: number; feedback: number }>('/bench/reset', {
    method: 'POST',
    body: JSON.stringify({ connectionId: demo.id }),
  });
  assert.equal(res.status, 200);
  assert.ok(res.body.feedback >= 1);
  const list = await api<{ feedback: unknown[]; unconverted: number }>(`/feedback?connectionId=${demo.id}`);
  assert.deepEqual(list.body.feedback, []);
  assert.equal(list.body.unconverted, 0);
});
