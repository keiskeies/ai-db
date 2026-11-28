import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashBenchResult, type AgentEvent, type BenchQuestion } from '@aidb/core';
import { Store } from '../src/store';
import {
  beginBenchRun,
  buildBenchReport,
  endBenchRun,
  runBenchQuestions,
  validateBenchQuestions,
} from '../src/features/accuracyBench';

function withStore(fn: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-bench-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  try {
    fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const resultSet = (columns: string[], rows: unknown[][]) =>
  ({
    durationMs: 2,
    sets: [{ columns: columns.map((name) => ({ name })), rows, rowCount: rows.length, durationMs: 2 }],
  }) as never;

/** 只读跑通的假连接：schema 固定两张表，任何 SELECT 都回同一份结果。 */
function fakeManager(options: { failSql?: string } = {}) {
  return {
    queries: [] as string[],
    async schema() {
      return [
        {
          name: 'shop',
          tables: [
            { name: 't_order', columns: [{ name: 'id' }, { name: 'amount' }, { name: 'created_at' }] },
            { name: 't_user', columns: [{ name: 'id' }, { name: 'name' }] },
          ],
        },
      ] as never;
    },
    async query(_connectionId: string, sql: string) {
      (this as any).queries.push(sql);
      if (options.failSql && sql.includes(options.failSql)) throw new Error(`no such table: ${options.failSql}`);
      return resultSet(['cnt'], [[7]]);
    },
  } as never;
}

/** 假 Agent：按脚本吐事件，记录会话模式，用于证明评测全程只读。 */
function fakeHost(script: (question: string) => AgentEvent[]) {
  const turns: Array<{ text: string; mode?: string; sessionId: string }> = [];
  const host = {
    turns,
    async startTurn(sessionId: string, input: { text: string; mode?: string }, onEvent: (event: AgentEvent) => void) {
      turns.push({ sessionId, text: input.text, mode: input.mode });
      for (const event of script(input.text)) onEvent(event);
    },
  };
  return host as never;
}

const question = (overrides: Partial<BenchQuestion> = {}): BenchQuestion => ({
  id: 'q1',
  question: '统计订单总数',
  ...overrides,
});

test('题集按连接+库隔离，整批替换保持顺序且可往返读取', () => {
  withStore((store) => {
    store.replaceBenchQuestions('conn-a', 'shop', [
      { question: ' 订单总数 ', expectedSql: 'SELECT COUNT(*) FROM t_order', tags: ['kpi'] },
      { question: '用户数', expectedSql: 'SELECT COUNT(*) FROM t_user' },
    ]);
    store.replaceBenchQuestions('conn-a', 'crm', [{ question: '客户数' }]);
    store.replaceBenchQuestions('conn-b', 'shop', [{ question: '另一个连接的题' }]);

    const shop = store.listBenchQuestions('conn-a', 'shop');
    assert.equal(shop.length, 2, '一个库一套题');
    assert.equal(shop[0].question, '订单总数', '首尾空格入库前就trim');
    assert.deepEqual(shop[0].tags, ['kpi']);
    assert.equal(store.listBenchQuestions('conn-a', 'crm').length, 1, '换库不串题');
    assert.equal(store.listBenchQuestions('conn-b', 'shop').length, 1, '换连接不串题');
    assert.ok(shop[0].id, '省略 id 时由存储层补齐');

    const replaced = store.replaceBenchQuestions('conn-a', 'shop', [{ question: '只剩一题' }]);
    assert.equal(replaced.length, 1, '替换是整批覆盖，不是追加');
    assert.equal(store.listBenchQuestions('conn-a', 'crm').length, 1, '替换只动当前库');
  });
});

test('参考答案与指纹成对写入，删除只影响指定题', () => {
  withStore((store) => {
    const added = store.addBenchQuestion('conn-a', 'shop', { question: '本月 GMV', expectedSql: 'SELECT SUM(amount) FROM t_order' })!;
    assert.ok(added.id);
    assert.equal(store.addBenchQuestion('conn-a', 'shop', { question: '   ' }), null, '空题不入库');

    const rows = [['2026-11', 1200], ['2026-10', 900]];
    const hash = hashBenchResult(rows);
    assert.equal(store.setBenchExpected('conn-a', 'shop', added.id, 'SELECT 1', hash.toUpperCase()), true);
    const patched = store.listBenchQuestions('conn-a', 'shop')[0];
    assert.equal(patched.expectedSql, 'SELECT 1');
    assert.equal(patched.expectedResultHash, hash, '指纹入库统一小写，否则手抄大写就永远判不过');

    assert.equal(store.setBenchExpected('conn-a', 'crm', added.id, 'SELECT 1'), false, '别的库改不到这题');
    assert.equal(store.deleteBenchQuestions('conn-a', 'shop', [added.id, '不存在']), 1);
    assert.equal(store.listBenchQuestions('conn-a', 'shop').length, 0);
  });
});

test('运行逐题落进度，刷新后仍能查到「已完成 n/m」与在跑的运行', () => {
  withStore((store) => {
    const run = store.startBenchRun({ connectionId: 'conn-a', database: 'shop', model: 'gpt-x', total: 3 });
    assert.equal(run.status, 'running');
    assert.equal(run.progress, 0);
    assert.equal(store.runningBenchRun('conn-a', 'shop')?.id, run.id);
    assert.equal(store.runningBenchRun('conn-a', 'crm'), undefined, '在跑状态也按库隔离');

    store.progressBenchRun(run.id, 2, [
      { questionId: 'q1', question: '一', ok: true, durationMs: 10, answered: true },
      { questionId: 'q2', question: '二', ok: false, failure: 'no_answer', reason: '没答', durationMs: 10, answered: false },
    ]);
    const mid = store.benchRun(run.id)!;
    assert.equal(mid.progress, 2);
    assert.equal(mid.passed, 1, '通过数随进度一起走');
    assert.equal(mid.items.length, 2);
    assert.equal(mid.status, 'running', '进度写入不改运行状态');

    const done = store.finishBenchRun(run.id, {
      status: 'succeeded',
      startedAtMs: Date.now() - 5,
      items: [
        ...mid.items,
        { questionId: 'q3', question: '三', ok: true, durationMs: 10, answered: true },
      ],
    })!;
    assert.equal(done.status, 'succeeded');
    assert.equal(done.progress, 3);
    assert.equal(done.summary!.passed, 2);
    assert.equal(store.runningBenchRun('conn-a', 'shop'), undefined);
    assert.equal(store.listBenchRuns('conn-a', 'shop', 1)[0]!.id, run.id);
  });
});

test('历史只留最近 20 次；重置按连接清空题集与历史', () => {
  withStore((store) => {
    for (let i = 0; i < 25; i += 1) store.startBenchRun({ connectionId: 'conn-a', database: 'shop', total: 1 });
    assert.equal(store.listBenchRuns('conn-a', 'shop', 50).length, 20);
    store.replaceBenchQuestions('conn-a', 'shop', [{ question: '一题' }]);
    const cleared = store.removeBenchScope('conn-a');
    assert.equal(cleared.questions, 1);
    assert.ok(cleared.runs >= 20);
    assert.equal(store.listBenchQuestions('conn-a', 'shop').length, 0);
    assert.equal(store.listBenchRuns('conn-a', 'shop').length, 0);
  });
});

test('体检：参考答案跑不通与 schema 漂移分别报出来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-bench-v-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  try {
    const res = await validateBenchQuestions({
      store,
      manager: fakeManager({ failSql: 't_ghost' }) as never,
      connectionId: 'conn-a',
      database: 'shop',
      questions: [
        question({ id: 'ok', expectedSql: 'SELECT COUNT(*) FROM t_order', expectedTables: ['t_order'] }),
        question({ id: 'broken', expectedSql: 'SELECT COUNT(*) FROM t_ghost' }),
        question({ id: 'drift', expectedSql: 'SELECT t_order.missing_col FROM t_order' }),
      ],
    });
    assert.equal(res.schemaLoaded, true);
    assert.equal(res.notExecutable, 1);
    const byId = new Map(res.perQuestion.map((row) => [row.questionId, row]));
    assert.equal(byId.get('ok')!.executable, true);
    assert.equal(byId.get('ok')!.resultHash, hashBenchResult([[7]]), '体检顺手给出可写回的指纹');
    assert.equal(byId.get('ok')!.rowCount, 1);
    assert.equal(byId.get('broken')!.executable, false);
    assert.match(byId.get('broken')!.error ?? '', /t_ghost/);
    assert.deepEqual(byId.get('broken')!.missingTables, ['t_ghost']);
    assert.deepEqual(byId.get('drift')!.missingColumns, ['t_order.missing_col']);
    assert.deepEqual(res.stale.map((row) => row.questionId), ['broken', 'drift']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同库运行互斥：第二次运行拿到在跑的 id，结束后才放行', () => {
  assert.equal(beginBenchRun('conn-a/shop', 'run-1'), undefined);
  assert.equal(beginBenchRun('conn-a/shop', 'run-2'), 'run-1');
  assert.equal(beginBenchRun('conn-a/crm', 'run-3'), undefined, '别的库不受影响');
  endBenchRun('conn-a/shop', 'run-2');
  assert.equal(beginBenchRun('conn-a/shop', 'run-4'), 'run-1', '别人的运行不能替我解锁');
  endBenchRun('conn-a/shop', 'run-1');
  assert.equal(beginBenchRun('conn-a/shop', 'run-5'), undefined);
  endBenchRun('conn-a/shop', 'run-5');
  endBenchRun('conn-a/crm', 'run-3');
});

test('评测全程只读：临时会话以 readonly 启动，跑完即删，写类语句判失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-bench-r-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  const sessionsBefore = store.listSessions().length;
  try {
    const host = fakeHost((text) =>
      text.includes('删除')
        ? [
            { type: 'tool_call', callId: 'c1', tool: 'run_sql', args: { sql: 'DELETE FROM t_order' } } as AgentEvent,
            {
              type: 'tool_result',
              callId: 'c1',
              tool: 'run_sql',
              result: { ok: false, summary: '只读模式', error: { message: '只读模式禁止写操作' } },
            } as AgentEvent,
          ]
        : [
            { type: 'tool_call', callId: 'c1', tool: 'run_sql', args: { sql: 'SELECT COUNT(*) FROM t_order' } } as AgentEvent,
            { type: 'tool_result', callId: 'c1', tool: 'run_sql', result: { ok: true, summary: '1 行' } } as AgentEvent,
            { type: 'text_delta', text: '共 7 单' } as AgentEvent,
          ],
    );
    const progress: number[] = [];
    const outcome = await runBenchQuestions({
      store,
      manager: fakeManager() as never,
      host,
      connectionId: 'conn-a',
      database: 'shop',
      questions: [question({ id: 'read', question: '统计订单总数' }), question({ id: 'write', question: '删除测试订单' })],
      onProgress: (done) => progress.push(done),
    });

    assert.deepEqual(progress, [1, 2], '每题都推一次进度');
    assert.equal(outcome.error, undefined);
    const turns = (host as never as { turns: Array<{ mode?: string; text: string }> }).turns;
    assert.equal(turns.length, 2);
    assert.ok(turns.every((turn) => turn.mode === 'readonly'), '评测会话必须是只读');
    assert.equal(store.listSessions().length, sessionsBefore, '评测会话是耗材，跑完就删');

    const read = outcome.items.find((item) => item.questionId === 'read')!;
    assert.equal(read.ok, true);
    assert.equal(read.sql, 'SELECT COUNT(*) FROM t_order', '失败用例要能一键打开的正是这条 SQL');
    assert.deepEqual(read.tablesUsed, ['t_order']);

    const write = outcome.items.find((item) => item.questionId === 'write')!;
    assert.equal(write.ok, false);
    assert.equal(write.failure, 'not_executable');
    assert.match(write.reason ?? '', /只读/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('结果口径不符判 result_mismatch，报告给出与上次的对比', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-bench-d-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  try {
    const host = fakeHost(() => [
      { type: 'tool_call', callId: 'c1', tool: 'run_sql', args: { sql: 'SELECT COUNT(*) FROM t_order' } } as AgentEvent,
      { type: 'tool_result', callId: 'c1', tool: 'run_sql', result: { ok: true, summary: '1 行' } } as AgentEvent,
      { type: 'text_delta', text: '共 7 单' } as AgentEvent,
    ]);
    const run = store.startBenchRun({ connectionId: 'conn-a', database: 'shop', model: 'gpt-x', total: 1 });
    const outcome = await runBenchQuestions({
      store,
      manager: fakeManager() as never,
      host,
      connectionId: 'conn-a',
      database: 'shop',
      questions: [question({ id: 'q1', expectedSql: 'SELECT 1', expectedResultHash: 'f'.repeat(64) })],
    });
    store.finishBenchRun(run.id, { status: 'succeeded', startedAtMs: Date.now(), items: outcome.items });

    const item = outcome.items[0];
    assert.equal(item.ok, false);
    assert.equal(item.failure, 'result_mismatch');
    assert.match(item.reason ?? '', /指纹|口径/);

    const report = buildBenchReport({ store, connectionId: 'conn-a', database: 'shop' });
    assert.equal(report.run!.id, run.id);
    assert.equal(report.previous, undefined, '只有一次运行时不做对比');
    assert.equal(report.stale.length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('取消评测：已判完的题保留结果，后面的题不再跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-bench-c-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  const before = store.listSessions().length;
  try {
    let turns = 0;
    const controller = new AbortController();
    const host = fakeHost(() => {
      turns += 1;
      controller.abort();
      return [
        { type: 'tool_call', callId: 'c1', tool: 'run_sql', args: { sql: 'SELECT COUNT(*) FROM t_order' } } as AgentEvent,
        { type: 'tool_result', callId: 'c1', tool: 'run_sql', result: { ok: true, summary: '1 行' } } as AgentEvent,
        { type: 'text_delta', text: '共 7 单' } as AgentEvent,
      ];
    });
    const outcome = await runBenchQuestions({
      store,
      manager: fakeManager() as never,
      host,
      connectionId: 'conn-a',
      database: 'shop',
      questions: [question({ id: 'q1' }), question({ id: 'q2' }), question({ id: 'q3' })],
      signal: controller.signal,
    });
    assert.equal(turns, 1, '中止之后不再启动新回合');
    assert.equal(outcome.items.length, 1, '已判完的第一题保留');
    assert.equal(outcome.items[0].ok, true);
    assert.match(outcome.error ?? '', /取消/);
    assert.equal(store.listSessions().length, before, '中止路径也要清掉临时会话');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
