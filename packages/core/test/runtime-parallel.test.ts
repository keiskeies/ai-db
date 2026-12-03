import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/agent/runtime';
import type { AgentEvent, LlmProvider, ProviderEvent, ProviderMessage, ProviderRequest, ToolCall, ToolResult } from '../src/agent/types';

/**
 * 只读并发（docs/33 G3）。
 *
 * 并发唯一能改变的是「等待时间是否重叠」；顺序、审批、消息对齐都不许变。
 * 所以断言全部围绕两件事：时间线（并发/串行的证据）与对齐（必须与串行路径一致）。
 */

type Step = { calls?: Array<{ name: string; args?: Record<string, unknown> }>; text?: string };

class ParallelProvider implements LlmProvider {
  id = 'parallel';
  label = 'Parallel';
  requests: ProviderRequest[] = [];
  private n = 0;
  constructor(private steps: Step[]) {}
  async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    // runtime 会原地追加消息，测试里必须快照，否则各步指向同一份最终历史
    this.requests.push({ ...req, messages: req.messages.map((message) => ({ ...message })) });
    const step = this.steps[Math.min(this.n, this.steps.length - 1)];
    this.n += 1;
    for (const event of (step.calls ?? []).map((call, i): ProviderEvent => ({ type: 'tool_call', call: { id: `s${this.n}c${i}`, name: call.name, args: call.args ?? {} } }))) {
      yield event;
    }
    if (step.text) yield { type: 'text', text: step.text };
    yield { type: 'done', stopReason: step.calls?.length ? 'tool_use' : 'end_turn' };
  }
}

const ok = (data: unknown = { rows: [] }): ToolResult => ({ ok: true, summary: 'ok', data, meta: { durationMs: 1 } });

function harness(steps: Step[], opts: {
  parallelReads?: boolean | (() => boolean);
  execute?: (call: ToolCall) => Promise<ToolResult>;
} = {}) {
  const timeline = { started: 0, active: 0, peak: 0 };
  const events: AgentEvent[] = [];
  let approvals = 0;
  const provider = new ParallelProvider(steps);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async (call) => {
      timeline.active += 1;
      timeline.started += 1;
      timeline.peak = Math.max(timeline.peak, timeline.active);
      try {
        return opts.execute ? await opts.execute(call) : await new Promise<ToolResult>((resolve) => setTimeout(() => resolve(ok()), 10));
      } finally {
        timeline.active -= 1;
      }
    },
    requestApproval: async () => {
      approvals += 1;
      return { decision: 'allow', scope: 'once' } as const;
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    parallelReads: opts.parallelReads,
  });
  return { runtime, provider, events, timeline, approvals: () => approvals };
}

const baseInput = {
  sessionId: 's1',
  userText: 'compare three tables',
  mode: 'ask' as const,
  environment: 'dev' as const,
  connectionReadonly: false,
  history: [],
  context: {},
};

const run = (h: ReturnType<typeof harness>) => h.runtime.run({ ...baseInput, sessionAllowed: new Set<string>(), alwaysAllowed: new Set<string>() });

/** n 条不同连接上的只读查询。 */
const reads = (n: number, sql = 'SELECT 1') => Array.from({ length: n }, (_, i) => ({ name: 'run_sql', args: { connectionId: `conn${i}`, sql } }));

/** 找到某一步请求里对齐的 assistant.toolCalls 与其后的 tool 消息。 */
function aligned(messages: ProviderMessage[]) {
  let last = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant' && (message.toolCalls?.length ?? 0) > 0) { last = i; break; }
  }
  if (last < 0) return undefined;
  const assistant = messages[last] as { role: 'assistant'; toolCalls?: { id: string }[] };
  const tools = messages.slice(last + 1).filter((m): m is Extract<ProviderMessage, { role: 'tool' }> => m.role === 'tool');
  return { calls: (assistant.toolCalls ?? []).map((call) => call.id), tools: tools.map((tool) => tool.toolCallId) };
}

test('默认关闭：同一步的只读调用严格串行', async () => {
  const h = harness([{ calls: reads(3) }, { text: 'done' }]);
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  assert.equal(h.timeline.peak, 1, '不开并发时任何时刻只该有一条调用在跑');
  assert.equal(h.timeline.started, 3);
  assert.equal(h.approvals(), 0, '只读调用不该问人');
});

test('开启后跨连接并发：三条只读查询同时在跑', async () => {
  const h = harness([{ calls: reads(3) }, { text: 'done' }], { parallelReads: true });
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  assert.equal(h.timeline.peak, 3, '不同 connectionId 的只读调用必须并发');
  assert.equal(outcome.toolCalls, 3);
  assert.equal(outcome.parallelCalls, 3, '并发计数要能被宿主采集成指标');
});

test('串行回合不计入并发指标', async () => {
  const h = harness([{ calls: reads(2) }, { text: 'done' }]);
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.toolCalls, 2);
  assert.ok(!outcome.parallelCalls, '没开并发时不该报并行量');
});

test('同一连接永远串行：并发会跑到事务与会话状态外面', async () => {
  const same = Array.from({ length: 3 }, () => ({ name: 'run_sql', args: { connectionId: 'conn1', sql: 'SELECT 1' } }));
  const h = harness([{ calls: same }, { text: 'done' }], { parallelReads: true });
  await h.runtime.run({ ...baseInput, context: { connection: { id: 'conn1', name: 'c', engine: 'mysql' } } as never, sessionAllowed: new Set<string>(), alwaysAllowed: new Set<string>() });
  assert.equal(h.timeline.peak, 1, '同连接并发等于共享会话状态，禁止');
});

test('并发上限 4：六条只读不会同时压向连接池', async () => {
  const h = harness([{ calls: reads(6) }, { text: 'done' }], { parallelReads: true });
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  assert.equal(h.timeline.peak <= 4, true, `峰值并发 ${h.timeline.peak} 应不超过 4`);
  assert.equal(h.timeline.started, 6);
});

test('乱序完成也必须按调用顺序对齐回填', async () => {
  const delays = [60, 5, 25];
  const h = harness([{ calls: reads(3) }, { text: 'done' }], {
    parallelReads: true,
    execute: (call) => {
      const index = Number(String(call.id).slice(-1));
      return new Promise<ToolResult>((resolve) => setTimeout(() => resolve(ok({ tag: call.args.connectionId })), delays[index]));
    },
  });
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  const step2 = h.provider.requests[1];
  const alignment = aligned(step2.messages);
  assert.ok(alignment, '第二步请求里应带上一步的工具结果');
  assert.deepEqual(alignment.tools, alignment.calls, 'tool 消息顺序必须与 assistant.toolCalls 一一对齐');
  // 完成顺序允许乱序：快的那条先出 tool_result
  const results = h.events.filter((e) => e.type === 'tool_result') as Array<Extract<AgentEvent, { type: 'tool_result' }>>;
  assert.equal(results.length, 3);
  assert.equal(results[0].callId.endsWith('c1'), true, '最快完成的是延迟 5ms 的那条');
});

test('一步里有写操作就整步串行，审批顺序保持可解释', async () => {
  const h = harness([
    { calls: [{ name: 'run_sql', args: { connectionId: 'conn0', sql: 'SELECT 1' } }, { name: 'run_sql', args: { connectionId: 'conn1', sql: 'UPDATE t SET a = 1' } }] },
    { text: 'done' },
  ], { parallelReads: true });
  await run(h);
  assert.equal(h.timeline.peak, 1, '含写调用的那一步退回串行');
  assert.equal(h.approvals(), 1, '写调用照常走一次审批');
});

test('update_plan 永不参与并发', async () => {
  const h = harness([
    { calls: [{ name: 'update_plan', args: { items: [{ text: '第一步', status: 'todo' }] } }, { name: 'run_sql', args: { connectionId: 'conn1', sql: 'SELECT 1' } }] },
    { text: 'done' },
  ], { parallelReads: true });
  const outcome = await run(h);
  assert.equal(h.timeline.peak, 1);
  assert.ok(h.events.some((e) => e.type === 'plan'), '计划仍要按顺序落到计划卡');
  assert.equal(outcome.status, 'done');
});

test('中止并发批次：按 aborted 收场', async () => {
  const controller = new AbortController();
  const h = harness([{ calls: reads(3) }, { text: 'done' }], {
    parallelReads: true,
    execute: async (call) => {
      if (call.args.connectionId === 'conn1') {
        controller.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      return ok();
    },
  });
  const outcome = await h.runtime.run({ ...baseInput, signal: controller.signal, sessionAllowed: new Set<string>(), alwaysAllowed: new Set<string>() });
  assert.equal(outcome.status, 'aborted');
});

test('宿主按步决定是否并发：事务开启之后退回串行', async () => {
  let allow = true;
  const h = harness([
    { calls: [{ name: 'begin_transaction', args: { connectionId: 'conn1' } }] },
    { calls: reads(3) },
    { text: 'done' },
  ], {
    parallelReads: () => allow,
    execute: async (call) => {
      if (call.name === 'begin_transaction') allow = false;
      return ok();
    },
  });
  const outcome = await run(h);
  assert.equal(outcome.status, 'done');
  assert.equal(allow, false);
  assert.equal(h.timeline.peak, 1, '开了事务的回合不得并发');
});
