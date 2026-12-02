import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/agent/runtime';
import { contextLinesForModel } from '../src/agent/providers/profile';
import type { AgentEvent, ApprovalPayload, ContextPressure, LlmProvider, ProviderEvent, ProviderRequest, ToolCall, ToolResult } from '../src/agent/types';

class ScriptedProvider implements LlmProvider {
  id = 'scripted';
  label = 'Scripted';
  calls = 0;
  requests: ProviderRequest[] = [];
  constructor(private scripts: ProviderEvent[][]) {}
  async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    // runtime 会原地追加消息，测试里必须快照，否则三条请求会指向同一份最终消息
    this.requests.push({ ...req, messages: req.messages.map((message) => ({ ...message })) });
    const script = this.scripts[Math.min(this.calls, this.scripts.length - 1)];
    this.calls++;
    for (const event of script) yield event;
  }
}

function result(ok = true, code = 'OK'): ToolResult {
  return ok
    ? { ok: true, summary: 'ok', data: { affected: 1 }, meta: { durationMs: 3 } }
    : { ok: false, summary: 'denied', error: { code, message: code }, meta: { durationMs: 1 } };
}

function writeCall(): ToolCall {
  return { id: 'call_1', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE users SET name = 1 WHERE id = 2' } };
}

const baseInput = {
  sessionId: 's1',
  userText: 'update one user',
  mode: 'ask' as const,
  environment: 'dev' as const,
  connectionReadonly: false,
  history: [],
  context: {},
};

test('runtime executes approved write and continues to a final answer', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: writeCall() }, { type: 'usage', tokensIn: 10, tokensOut: 5 }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'updated' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  let executed = 0;
  let approved = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async (payload) => {
      approved++;
      assert.equal(payload.risk, 'write');
      return { decision: 'allow', scope: 'once' };
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 1);
  assert.equal(approved, 1);
  assert.equal(outcome.toolCalls, 1);
  assert.ok(events.some((e) => e.type === 'approval_required'));
  assert.ok(events.some((e) => e.type === 'approval_resolved' && e.decision === 'allow'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.result.ok));
  assert.equal(outcome.text, 'updated');
});

test('runtime honors approval denial without executing', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: writeCall() }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'not executed' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  let executed = 0;
  const events: AgentEvent[] = [];
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 0);
  assert.ok(events.some((e) => e.type === 'tool_result' && e.result.error?.code === 'APPROVAL_DENIED'));
});

test('runtime propagates timedOut on approval_resolved (C8 验 3)', async () => {
  // 审批等待超时（5 分钟无人确认）由 gateway waitApproval 自动拒绝，decision 带 timedOut=true；
  // runtime 必须在 approval_resolved 事件里原样透传，桌面/移动端才能显示「已自动拒绝」。
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: writeCall() }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'skipped by timeout' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => { throw new Error('should not execute'); },
    requestApproval: async () => ({ decision: 'deny', scope: 'once', timedOut: true }),
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  const resolved = events.find((e) => e.type === 'approval_resolved') as { decision: string; timedOut?: boolean } | undefined;
  assert.ok(resolved, '必须发出 approval_resolved');
  assert.equal(resolved.decision, 'deny');
  assert.equal(resolved.timedOut, true, '超时拒绝必须带 timedOut=true');
});

test('readonly connections deny writes and never ask for approval', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: writeCall() }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'blocked' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  let executed = 0;
  let approvals = 0;
  const events: AgentEvent[] = [];
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async () => {
      approvals++;
      return { decision: 'allow', scope: 'once' };
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, connectionReadonly: true, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(executed, 0);
  assert.equal(approvals, 0);
  assert.ok(events.some((e) => e.type === 'tool_result' && e.result.error?.code === 'PERMISSION_DENIED'));
  assert.equal(outcome.status, 'done');
});

test('update_plan is applied in-process and emits a plan event', async () => {
  const provider = new ScriptedProvider([
    [
      {
        type: 'tool_call',
        call: {
          id: 'plan_1',
          name: 'update_plan',
          args: { items: [{ text: 'inspect schema', status: 'done' }, { text: 'run query', status: 'doing' }] },
        },
      },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [{ type: 'text', text: 'planning done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(executed, 0);
  assert.equal(outcome.plan.length, 2);
  assert.equal(outcome.plan[1].status, 'doing');
  const planEvent = events.find((e) => e.type === 'plan');
  assert.ok(planEvent && planEvent.type === 'plan' && planEvent.items.length === 2);
});

test('runtime nudges the model when a plan is not updated after tools run', async () => {
  const query = (id: string): ToolCall => ({ id, name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT 1' } });
  const provider = new ScriptedProvider([
    [
      {
        type: 'tool_call',
        call: { id: 'plan_1', name: 'update_plan', args: { items: [{ text: 'first', status: 'doing' }, { text: 'second', status: 'todo' }] } },
      },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [
      { type: 'tool_call', call: query('q1') },
      { type: 'tool_call', call: query('q2') },
      { type: 'done', stopReason: 'tool_use' },
    ],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  // 第三个请求（最终回答前）应能看到附着在工具结果上的计划提醒
  const toolMessages = provider.requests[2].messages.filter((message) => message.role === 'tool');
  assert.ok(toolMessages.some((message) => message.content.includes('[plan reminder]')));
});

test('runtime rescues a tool call the model wrote as XML text', async () => {
  const provider = new ScriptedProvider([
    [
      {
        type: 'text',
        text: '我先查一下结构。\n<function_calls>\n<invoke name="inspect_schema">\n<parameter name="connectionId">c1</parameter>\n</invoke>\n</function_calls>',
      },
      { type: 'done', stopReason: 'end_turn' },
    ],
    [{ type: 'text', text: '一共 3 张表。' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(executed, 1);
  assert.equal(outcome.toolCalls, 1);
  assert.ok(events.some((e) => e.type === 'tool_call' && e.tool === 'inspect_schema'));
  assert.ok(events.some((e) => e.type === 'text_replace'));
  assert.ok(!outcome.text.includes('<invoke'), outcome.text);
  assert.match(outcome.text, /一共 3 张表/);
});

const sqlContext = {
  databases: [
    {
      name: 'ziyou_mall_center',
      tables: [
        {
          name: 't_order',
          type: 'table' as const,
          columns: [
            { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
            { name: 'created_timestamp', type: 'datetime', nullable: false, primaryKey: false },
            { name: 'money', type: 'decimal(12,2)', nullable: true, primaryKey: false },
          ],
        },
      ],
    },
  ],
};

test('SQL failure carries a column-level repair hint into the next model call', async () => {
  const badCall: ToolCall = { id: 'call_bad', name: 'run_sql', args: { connectionId: 'c1', sql: "SELECT created_at FROM t_order WHERE status = 'COMPLETE'" } };
  const fixedCall: ToolCall = { id: 'call_fix', name: 'run_sql', args: { connectionId: 'c1', sql: "SELECT created_timestamp FROM t_order WHERE status = 'COMPLETE'" } };
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: badCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'tool_call', call: fixedCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '修正后已执行' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async (call) => {
      executed += 1;
      if (String(call.args.sql).includes('created_at')) {
        return { ok: false, summary: 'SQL 失败', error: { code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'created_at' in 'field list'" }, meta: { durationMs: 2 } };
      }
      return result();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, context: sqlContext, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(executed, 2);
  assert.equal(outcome.status, 'done');
  const repair = provider.requests[1]?.messages.filter((message) => message.role === 'tool').at(-1);
  assert.ok(repair, '第二次请求必须带 tool 结果');
  const content = String(repair.content);
  assert.match(content, /"repair"/);
  assert.match(content, /ER_BAD_FIELD_ERROR/);
  assert.match(content, /created_timestamp/);
  assert.match(content, /suggestions/);
  assert.match(content, /created_timestamp \(t_order\)/);
  assert.doesNotMatch(content, /exhausted/);
});

test('SQL repair stops after two attempts and tells the model to stop retrying', async () => {
  const badCall: ToolCall = { id: 'call_bad', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT nope FROM t_order' } };
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: badCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'tool_call', call: badCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'tool_call', call: badCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '这条 SQL 仍然失败' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: false, summary: 'SQL 失败', error: { code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'nope'" }, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, context: sqlContext, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.toolCalls, 3);
  const exhausted = provider.requests[3]?.messages.filter((message) => message.role === 'tool').at(-1);
  assert.ok(exhausted);
  assert.match(String(exhausted.content), /"exhausted":true/);
  assert.match(String(exhausted.content), /不要再重复同一 SQL/);
});


test('runtime accepts command-scoped tools without the global catalog', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: { id: 'scoped_1', name: 'compose_report', args: { title: 't' } } }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const compose = {
    name: 'compose_report',
    description: 'submit report',
    risk: 'read' as const,
    inputSchema: { type: 'object' as const, additionalProperties: true, properties: {} },
  };
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    tools: [{ name: compose.name, description: compose.description, inputSchema: compose.inputSchema }],
    getTool: (name) => (name === 'compose_report' ? compose : undefined),
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  const outcome = await runtime.run({ ...baseInput, userText: 'write a report' });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 1);
  assert.deepEqual(provider.requests[0].tools.map((tool) => tool.name), ['compose_report']);
  const toolMessage = provider.requests[1]?.messages.find((message) => message.role === 'tool');
  assert.ok(toolMessage && toolMessage.role === 'tool');
  assert.match(toolMessage.content, /"resultRef":"scoped_1"/);
});

test('unknown table gets a nearest-table suggestion', async () => {
  const badCall: ToolCall = { id: 'call_t', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT COUNT(*) FROM t_ordr' } };
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: badCall }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '表名写错了' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: false, summary: 'SQL 失败', error: { code: 'ER_NO_SUCH_TABLE', message: "Table 'ziyou_mall_center.t_ordr' doesn't exist" }, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
  });
  await runtime.run({ ...baseInput, context: sqlContext, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  const content = String(provider.requests[1]?.messages.filter((message) => message.role === 'tool').at(-1)?.content);
  assert.match(content, /"suggestions":\["t_order"\]/);
});

// ---------- 步数 / 缓存 / 上下文：底部状态条的真实数据来源 ----------

function statsRuntime(
  scripts: ProviderEvent[][],
  events: AgentEvent[],
  extra: { maxSteps?: number; now?: () => number; executeTool?: () => Promise<ToolResult> } = {},
) {
  const provider = new ScriptedProvider(scripts);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: extra.executeTool ?? (async () => result()),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'turn_1',
    ...(extra.maxSteps !== undefined ? { maxSteps: extra.maxSteps } : {}),
    ...(extra.now ? { now: extra.now } : {}),
  });
  return { provider, runtime };
}

test('runtime reports step count and a turn_usage summary', async () => {
  const events: AgentEvent[] = [];
  const { runtime } = statsRuntime(
    [
      [{ type: 'tool_call', call: writeCall() }, { type: 'usage', tokensIn: 100, tokensOut: 20 }, { type: 'done', stopReason: 'tool_use' }],
      [{ type: 'text', text: 'done' }, { type: 'usage', tokensIn: 300, tokensOut: 40 }, { type: 'done', stopReason: 'end_turn' }],
    ],
    events,
  );
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  // 两步工具循环 → steps=2，模型调用也是 2 次
  assert.equal(outcome.steps, 2);
  assert.equal(outcome.modelCalls, 2);
  // 单轮回答（无工具）固定是 1 步
  const summary = events.find((e) => e.type === 'turn_usage');
  assert.ok(summary && summary.type === 'turn_usage');
  assert.equal(summary.steps, 2);
  assert.equal(summary.modelCalls, 2);
  assert.equal(summary.tokensIn, 400);
  assert.equal(summary.tokensOut, 60);
  // 上下文占用取最近一次调用的输入，而不是累计输入
  assert.equal(summary.contextTokens, 300);
});

test('runtime leaves cache fields absent when the provider reports none', async () => {
  const events: AgentEvent[] = [];
  const { runtime } = statsRuntime([[{ type: 'text', text: 'hi' }, { type: 'usage', tokensIn: 50, tokensOut: 5 }, { type: 'done', stopReason: 'end_turn' }]], events);
  const outcome = await runtime.run({ ...baseInput });
  assert.equal(outcome.usage.cacheHitTokens, undefined, '不能把「服务商没报缓存」当成 0% 命中');
  const summary = events.find((e) => e.type === 'turn_usage');
  assert.ok(summary && summary.type === 'turn_usage');
  assert.equal(summary.cacheHitTokens, undefined);
});

test('runtime accumulates cache hit/miss across model calls', async () => {
  const events: AgentEvent[] = [];
  const { runtime } = statsRuntime(
    [
      [
        { type: 'tool_call', call: writeCall() },
        { type: 'usage', tokensIn: 100, tokensOut: 10, cacheHitTokens: 80, cacheMissTokens: 20 },
        { type: 'done', stopReason: 'tool_use' },
      ],
      [{ type: 'text', text: 'ok' }, { type: 'usage', tokensIn: 200, tokensOut: 15, cacheHitTokens: 190, cacheMissTokens: 10 }, { type: 'done', stopReason: 'end_turn' }],
    ],
    events,
  );
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.usage.cacheHitTokens, 270);
  assert.equal(outcome.usage.cacheMissTokens, 30);
  const summary = events.find((e) => e.type === 'turn_usage');
  assert.ok(summary && summary.type === 'turn_usage');
  assert.equal(summary.cacheHitTokens, 270);
  assert.equal(summary.cacheMissTokens, 30);
});

test('runtime measures model-only duration for tok/s', async () => {
  // 可控时钟：每次 now() 前进 100ms，用来验证耗时只统计模型调用段
  let clock = 0;
  const now = () => (clock += 100);
  const events: AgentEvent[] = [];
  const { runtime } = statsRuntime([[{ type: 'text', text: 'hi' }, { type: 'usage', tokensIn: 10, tokensOut: 50 }, { type: 'done', stopReason: 'end_turn' }]], events, { now });
  const outcome = await runtime.run({ ...baseInput });
  assert.ok(outcome.modelDurationMs > 0, 'tok/s 的分母必须被测量');
  const summary = events.find((e) => e.type === 'turn_usage');
  assert.ok(summary && summary.type === 'turn_usage');
  assert.equal(summary.modelDurationMs, outcome.modelDurationMs);
});

test('turn_usage is emitted for aborted and failed turns too', async () => {
  const abortEvents: AgentEvent[] = [];
  const controller = new AbortController();
  controller.abort();
  const { runtime: abortedRuntime } = statsRuntime([[{ type: 'text', text: 'x' }, { type: 'done', stopReason: 'end_turn' }]], abortEvents);
  const abortedOutcome = await abortedRuntime.run({ ...baseInput, signal: controller.signal });
  assert.equal(abortedOutcome.status, 'aborted');
  assert.ok(abortEvents.some((e) => e.type === 'turn_usage'), '中止的回合也要定格状态条');

  const failEvents: AgentEvent[] = [];
  const provider = new ScriptedProvider([[]]);
  provider.stream = async function* () {
    throw Object.assign(new Error('boom'), { code: 'PROVIDER_ERROR' });
  };
  const failing = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => failEvents.push(event),
    generateId: () => 'turn_2',
  });
  const failedOutcome = await failing.run({ ...baseInput });
  assert.equal(failedOutcome.status, 'error');
  assert.ok(failEvents.some((e) => e.type === 'turn_usage'), '失败的回合也要定格状态条');
});

// ---------- 回合中止：没有回合级时间上限，只有「用户停止」与「连接停摆」 ----------
//
// 事故背景：48 万毫秒硬上限到点 abort，runtime 一律写「用户中止」，
// 用户没点停止却看到「已中止」。修法是区分原因吗？不是——真正的问题是那一秒定时器
// 本来就不该存在：它只看总时长，健康长回合和真卡死的连接在它眼里一模一样。
// 现在时间不再参与任何中止判定，卡死由字节流那一层（providers/common.ts）报 PROVIDER_STALLED。

/** 造一个「每步都调一次工具、永不收敛」的脚本，用来模拟慢慢磨的长回合。 */
function grindingScripts(steps: number): ProviderEvent[][] {
  return Array.from({ length: steps }, (_, i) => [
    { type: 'tool_call', call: { id: `call_${i}`, name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT 1' } } },
    { type: 'done', stopReason: 'tool_use' },
  ]);
}

function toolMessages(provider: ScriptedProvider, requestIndex: number): string[] {
  return provider.requests[requestIndex]?.messages.filter((message) => message.role === 'tool').map((message) => String(message.content)) ?? [];
}

test('时间不再参与中止判定：时钟狂转、步数没跑满的长回合必须自己跑到 done', async () => {
  const events: AgentEvent[] = [];
  // 每步「消耗」10 分钟——按老的 480 秒预算，第 1 步就该被掐断
  let clock = 0;
  const now = () => (clock += 600_000);
  const { provider, runtime } = statsRuntime(grindingScripts(4), events, { now, maxSteps: 4 });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'error', '最后一步工具结果尚未收尾，不能被时间或步数伪装成完成');
  assert.equal(outcome.stop, 'max_steps');
  assert.equal(outcome.steps, 4);
  assert.ok(!events.some((event) => event.type === 'aborted'), '没有任何人中止，就不该有 aborted 事件');
  assert.ok(!events.some((event) => event.type === 'done'), '未完成回合不能发 done');
  assert.equal(provider.calls, 4);
});

test('工具结果里不再出现任何「时间预算快用完了」的收敛指令', async () => {
  const events: AgentEvent[] = [];
  let clock = 0;
  const now = () => (clock += 600_000);
  const { provider, runtime } = statsRuntime(grindingScripts(3), events, { now, maxSteps: 3 });
  await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  const allToolContents = [0, 1, 2].flatMap((i) => toolMessages(provider, i + 1)).join('\n');
  assert.doesNotMatch(allToolContents, /deadline reminder/, '提醒是定时器的同伙：没有掐断就不该催模型提前收尾');
  assert.doesNotMatch(allToolContents, /时间预算/);
});

test('用户手动中止：reason 与 cause 都如实写 user', async () => {
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  controller.abort();
  const { runtime } = statsRuntime([[{ type: 'text', text: 'x' }, { type: 'done', stopReason: 'end_turn' }]], events);
  const outcome = await runtime.run({ ...baseInput, signal: controller.signal });
  const abortedEvent = events.find((e) => e.type === 'aborted');
  assert.ok(abortedEvent && abortedEvent.type === 'aborted');
  assert.equal(abortedEvent.cause, 'user');
  assert.equal(abortedEvent.reason, '用户中止');
  assert.equal(outcome.abortCause, 'user');
});

test('模型连接停摆：按 aborted 处理并写明可继续，而不是报成调用失败', async () => {
  const events: AgentEvent[] = [];
  // 半截正文已经打出去了——报 error 会让它变成红色失败并丢掉续跑检查点
  const stalled = Object.assign(new Error('模型接口连续 300 秒没有任何响应，已断开本次调用'), {
    name: 'ProviderStallError',
    code: 'PROVIDER_STALLED',
  });
  const provider = new ScriptedProvider([[{ type: 'text', text: '已处理前 12 张表' }]]);
  provider.stream = function () {
    return (async function* () {
      yield { type: 'text', text: '已处理前 12 张表' } as ProviderEvent;
      throw stalled;
    })();
  };
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'turn_1',
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'aborted', '停摆不是失败：进度是真的，还能续');
  assert.equal(outcome.abortCause, 'stalled');
  assert.match(outcome.text, /已处理前 12 张表/, '半截正文要留着，续跑才有落点');
  const abortedEvent = events.find((e) => e.type === 'aborted');
  assert.ok(abortedEvent && abortedEvent.type === 'aborted');
  assert.equal(abortedEvent.cause, 'stalled');
  assert.notEqual(abortedEvent.reason, '用户中止', '用户没点停止，不能这么写');
  assert.match(abortedEvent.reason, /无响应/);
  assert.match(abortedEvent.reason, /可继续/);
  assert.ok(!events.some((event) => event.type === 'error'), '停摆不该再发一个 error 事件');
});

test('真正的调用失败仍然是 error，不能被停摆分支吞掉', async () => {
  const events: AgentEvent[] = [];
  const provider = new ScriptedProvider([[]]);
  provider.stream = function () {
    return (async function* () {
      throw Object.assign(new Error('模型接口返回 500'), { code: 'PROVIDER_HTTP' });
    })();
  };
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'turn_1',
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.error?.code, 'PROVIDER_HTTP');
  assert.ok(events.some((event) => event.type === 'error'));
});

/** 造一个跑一次 run_sql 就收尾的 runtime，返回喂给模型的那条 tool 消息。 */
async function toolMessageForRows(rows: unknown[], budget: (pressure: ContextPressure) => number) {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: { id: 'q1', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT * FROM t' } } }, { type: 'usage', tokensIn: 100, tokensOut: 5 }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: true, summary: `返回 ${rows.length} 行`, data: { rows }, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    resultCharBudget: budget,
  });
  await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  const toolMessage = provider.requests[1].messages.filter((m) => m.role === 'tool').at(-1)!;
  return String(toolMessage.content);
}

const wideRows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i, name: `row-${i}-payload`, note: 'x'.repeat(40) }));

test('工具结果按预算装箱：预算大就多给行，不再卡死 50 行', async () => {
  const roomy = await toolMessageForRows(wideRows(400), () => 120_000);
  assert.ok(!roomy.includes('[truncated]'), '预算够就不该出现截断标记');
  const parsed = JSON.parse(roomy);
  assert.equal(parsed.data.rows.length, 400, '大预算要能一次给满 400 行');
});

test('预算不足时按字符预算裁行，并告诉模型剩多少行怎么续', async () => {
  const rows = wideRows(400);
  const tight = await toolMessageForRows(rows, () => 6_000);
  assert.ok(tight.length <= 6_000, `实际 ${tight.length} 字符，越过预算`);
  assert.match(tight, /\[truncated\]/);
  assert.match(tight, /LIMIT\/OFFSET/, '要给出拿剩下的数据的办法');
  const body = JSON.parse(tight.split('\n[truncated]')[0]);
  assert.ok(body.data.rows.length > 0 && body.data.rows.length < 400);
  assert.equal(body.data.totalRows, 400, '要说清总行数，模型才知道还差多少');
  assert.equal(body.data.rowRange, `1-${body.data.rows.length}`);
  assert.equal(body.meta.truncated, true);
});

test('预算随上下文占用收缩：同一份数据后半程给得更少', async () => {
  const rows = wideRows(400);
  // 同一个 provider 回合里 contextTokens 会增长，这里用两个固定值模拟开局与后半程
  const early = await toolMessageForRows(rows, () => 120_000);
  const late = await toolMessageForRows(rows, () => 4_000);
  const earlyRows = JSON.parse(early).data.rows.length;
  assert.match(late, /\[truncated\]/);
  const lateBody = JSON.parse(late.split('\n[truncated]')[0]);
  assert.ok(lateBody.data.rows.length < earlyRows, '上下文吃紧时给得更少');
  assert.equal(lateBody.data.totalRows, earlyRows || lateBody.data.totalRows, '总行数始终要说清');
});

test('非行式结果超预算时保留前缀而不是整块丢弃', async () => {
  const longDoc = 'AI_DB 说明 '.padEnd(4000, 'x');
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: { id: 'r1', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT 1' } } }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: true, summary: '读文件', data: longDoc, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: () => undefined,
    generateId: () => 'id_r',
    resultCharBudget: () => 1_200,
  });
  await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  const msg = String(provider.requests[1].messages.filter((m) => m.role === 'tool').at(-1)!.content);
  assert.ok(msg.length <= 1_200, `实际 ${msg.length}`);
  const body = JSON.parse(msg).data as string;
  assert.match(body, /^AI_DB 说明/, '要留下正文开头');
  assert.match(body, /…\(truncated\)/);
});

test('行式结果里首行超预算时保留该行 JSON 前缀，而不是整行丢弃（GROUP_CONCAT 场景）', async () => {
  // 单行巨大：GROUP_CONCAT 把整表列拼成一行，序列化后远超预算
  const giantRow = [Array.from({ length: 2000 }, (_, i) => `col_${i}=${'v'.repeat(40)}`).join(',')];
  const msg = await toolMessageForRows(giantRow, () => 1_500);
  assert.ok(msg.length <= 1_500, `实际 ${msg.length} 字符，越过预算`);
  assert.match(msg, /row truncated/, '要显式标注这行被截断');
  assert.match(msg, /LIMIT\/OFFSET/, '要给出怎么拿剩余数据的下一步');
  const body = JSON.parse(msg);
  assert.match(String(body.data), /^col_0=/, '要保留该行的 text 前缀（开头几个列）');
});

test('行式结果里首行超预算但空间足够放开头时，内容不是空壳 omitted', async () => {
  const giantRow = [{ name: 't_orders', cols: Array.from({ length: 3000 }, (_, i) => `c${i}`).join(',') }];
  const msg = await toolMessageForRows(giantRow, () => 2_000);
  const body = JSON.parse(msg);
  assert.match(String(body.data), /t_orders/, '要能看到表名');
  assert.match(String(body.data), /c0/, '要能看到列前缀');
});

test('maxSteps=0 表示无步数上限：跑完脚本里所有工具调用，不受步数卡停', async () => {
  const events: AgentEvent[] = [];
  // 5 步工具调用，最后跟一个真正收敛的终局脚本；若 maxSteps 是某个固定值会提前卡停
  const scripts = [
    ...Array.from({ length: 5 }, (_, i) => [
      { type: 'tool_call' as const, call: { id: `call_${i}`, name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT 1' } } },
      { type: 'done' as const, stopReason: 'tool_use' },
    ]),
    [{ type: 'text' as const, text: 'done' }, { type: 'done' as const, stopReason: 'end_turn' }],
  ];
  const { provider, runtime } = statsRuntime(scripts, events, { maxSteps: 0 });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(provider.requests.length, 6, '5 个工具脚本 + 1 个最终回答 = 6 次模型调用');
  assert.equal(outcome.steps, 6, '跑完 5 个工具轮 + 1 个终止回答 = 6 步，不受固定步数卡停');
});

test('contextTokenBudget 触发时折叠最早的工具往返并发出结构化事件', async () => {
  const events: AgentEvent[] = [];
  // 每一轮有一个 run_sql 工具调用并上报递增的 tokensIn（contextTokens 用最近一次）；
  // 最后一轮把值抬过阈值，并收敛到一个 end_turn 终局脚本。
  // 注意：压缩触发看两件事——(a) 服务商上报的 contextTokens 越过阈值（窗口压力信号），
  // (b) 本地保存的消息缓冲真的超过该预算（估计算子，单位与本预算一致）。测试用很小的
  // 缓冲预算，让「真的被折叠」这条路径被走到。
  const scripts = [
    ...Array.from({ length: 3 }, (_, i) => [
      { type: 'tool_call' as const, call: { id: `c${i}`, name: 'run_sql', args: { connectionId: 'c1', sql: `SELECT ${i}` } } },
      { type: 'usage' as const, tokensIn: 85_000 + i * 10_000, tokensOut: 10 },
      { type: 'done' as const, stopReason: 'tool_use' },
    ]),
    [{ type: 'text' as const, text: 'done' }, { type: 'done' as const, stopReason: 'end_turn' }],
  ];
  // 缓冲预算 150：contextTokens 任意一轮（≥85k）都远超它，且本地消息缓冲也超过它 → 真折叠
  const provider = new ScriptedProvider(scripts);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => ({ ok: true, summary: 'ok', data: {}, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'id',
    contextTokenBudget: 150,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  // 压缩发的是结构化事件（docs/32 C10），不再借正文塞一句方括号说明：
  // 那句话读起来像模型在讲答案，而且报不出「压了哪几段、数据行还能不能取回」。
  const compacted = events.filter((e): e is Extract<AgentEvent, { type: 'compacted' }> => e.type === 'compacted');
  assert.ok(compacted.length >= 1, '超过预算后应触发中途压缩');
  assert.ok(compacted.every((e) => e.layer === 'mid'), '回合中途的压缩标 mid 层');
  assert.ok(compacted.every((e) => e.droppedMessages > 0 && e.freedTokens > 0), '每条压缩都要报出少带了几条历史、腾出多少，而不是只报个「压过」');
  // 本用例没给 contextTokenTarget（未填时目标回落到触发线），所以只能断言不越过触发线；
  // 「目标严格低于触发线」这条不变量针对的是网关那条双线计算，见 gateway 的压缩预算用例。
  assert.ok(compacted.every((e) => e.target <= e.trigger), '压缩目标不得越过触发线，否则会反复触发');
  assert.equal(events.some((e) => e.type === 'text_delta' && /上下文已随预算压缩/.test(e.text)), false, '压缩说明不再混进正文');
  assert.ok(outcome.steps >= 4, '压缩后回合仍继续跑完后续步骤，而不是被截停');
});

test('回归：提示词很宽时中途压缩也不许把历史清空（口径两次扣提示词的事故）', async () => {
  // 事故形状（2026-12-02 回归核查）：宿主给的两条线是历史口径（room 已扣提示词），
  // runtime 又拿它们减一次 promptTokens 当历史预算。提示词 9000 / 窗口 16384 时预算算成
  // 1 token，于是每一步都把整段历史压成「最初提问 + 最近一组」，模型第 3 步就看不见
  // 第 1–2 步查到了什么——用户表现为「聊着聊着全忘了、同一条 SQL 反复重跑」。
  const events: AgentEvent[] = [];
  const rounds = 6;
  const scripts: ProviderEvent[][] = [
    ...Array.from({ length: rounds }, (_, i) => [
      { type: 'tool_call' as const, call: { id: `c${i}`, name: 'run_sql', args: { sql: `select a, b from t_${i}` } } },
      { type: 'done' as const, stopReason: 'tool_use' as const },
    ]),
    [{ type: 'text' as const, text: 'done' }, { type: 'done' as const, stopReason: 'end_turn' as const }],
  ];
  // 提示词实测约 9000 token（宽库 schema + 满工具目录的形状：4 字符 ≈ 1 token）。
  const system = 's'.repeat(4 * 9000);
  const prompts: number[] = [];
  const lines = (p: ContextPressure) => {
    prompts.push(p.promptTokens);
    return contextLinesForModel({ contextWindow: 16384, maxOutputTokens: 4096, percent: 70, promptTokens: p.promptTokens });
  };
  const provider = new ScriptedProvider(scripts);
  const runtime = new AgentRuntime({
    provider,
    tools: [{ name: 'run_sql', description: 'run sql', inputSchema: { type: 'object', properties: {} } }],
    buildSystem: () => system,
    executeTool: async () => ({ ok: true, summary: '查到 40 行', data: { columns: ['a', 'b'], rows: [['x', 'v'.repeat(5000)]] }, meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'turn_1',
    contextTokenBudget: (p) => lines(p).trigger,
    contextTokenTarget: (p) => lines(p).target,
  });
  const outcome = await runtime.run({ ...baseInput, userText: '最初的问题：算 3 月 GMV', sessionAllowed: new Set(), alwaysAllowed: new Set() });
  const compacted = events.filter((e): e is Extract<AgentEvent, { type: 'compacted' }> => e.type === 'compacted');
  assert.equal(outcome.status, 'done', '回合要跑完');
  assert.ok(compacted.length >= 1, '宽提示词 + 小窗口确实越过了触发线');
  // 修复后：一次降级就达标（早几条结果折叠成一行），后续步骤不再反复压。
  assert.equal(compacted.length, 1, `压缩只做一次就达标，每步都压说明历史预算又算错了：${compacted.length} 次`);
  const historyBudget = compacted[0].target - prompts[prompts.length - 1];
  assert.ok(historyBudget >= 4000, `裁完的历史至少保住 MIN_HISTORY_TOKENS，实际 ${historyBudget}`);
  const last = provider.requests[provider.requests.length - 1];
  assert.ok(last.messages.length >= 2 * rounds, `最近一次请求要带着整段历史（只裁正文不删组），实际 ${last.messages.length} 条`);
  assert.ok(JSON.stringify(last.messages).includes('最初的问题'), '最初目标不能被压掉');
  assert.ok(JSON.stringify(last.messages).includes('t_0'), '早先跑过的 SQL 要留着，否则模型会把同一条查询再跑一遍');
});

// ---------- 输出被截断：「莫名其妙就停了」的头号来源 ----------
//
// 事故原话：「agent 总是莫名其妙就停止了，也不知道什么原因，但目标计划的 item icon 还在转圈圈」。
// 排查下来，最常见的一档不是连接断了，而是模型这一步把回复写到超出 max_tokens：
// provider 把残缺的 JSON 兜成 `{}`，半截工具调用既不执行也没人解释，回合就以 done 收场，
// 界面只能显示「已完成」。所以这里要钉住三件事：截断必须被认出来、自动续一次、
// 续不动就如实报错并且**绝不执行半截参数**。

const truncatedCall: ToolCall = { id: 'call_trunc', name: 'run_sql', args: {} };

test('输出被截断时自动接着做一轮，而不是当成正常完成', async () => {
  const events: AgentEvent[] = [];
  const scripts = [
    // 第一步：说了一半 + 一个只写出名字的调用，然后被 max_tokens 拦腰截断
    [
      { type: 'text' as const, text: '我先查 A 组表的结构，然后是 B 组：' },
      { type: 'tool_call' as const, call: truncatedCall },
      { type: 'done' as const, stopReason: 'length' },
    ],
    // 第二步：模型收到「你被截断了」之后正常收敛
    [{ type: 'text' as const, text: '剩下 3 张表查完，结论如上' }, { type: 'done' as const, stopReason: 'end_turn' }],
  ];
  let executed = 0;
  const { provider, runtime } = statsRuntime(scripts, events, {
    executeTool: async () => {
      executed++;
      return result();
    },
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });

  assert.equal(outcome.status, 'done');
  assert.equal(outcome.stop, 'end_turn', '续跑成功收下尾，就该算真说完');
  assert.equal(executed, 0, '半截参数不能执行：run_sql 带空 sql 跑一趟只会换来看不懂的报错');
  assert.equal(provider.calls, 2, '被截断的那一步要重问一次');
  // 续跑提示必须带着「上一说到哪」，否则模型会从头再说一遍，越续越长
  const resumed = provider.requests[1]?.messages ?? [];
  const assistantPartial = resumed.filter((m) => m.role === 'assistant').map((m) => String(m.content)).join('\n');
  assert.match(assistantPartial, /我先查 A 组表的结构/, '半截正文要回灌，给模型一个接续的落点');
  const userNudge = resumed.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
  assert.match(userNudge, /超出了单次输出上限/);
  assert.match(userNudge, /一次只发起一个工具调用/);
  assert.ok(
    events.some((e) => e.type === 'text_delta' && /输出被截断，正在自动接着往下做/.test(e.text)),
    '用户得看得见界面自动续了一次，不然还是「莫名其妙」',
  );
  assert.ok(!events.some((e) => e.type === 'error'), '一次截断就报错太急：多数情况续一次就过');
  assert.match(outcome.text, /我先查 A 组表的结构/, '半截正文已经发过 text_delta，也必须留在 result.text 里');
  assert.match(outcome.text, /剩下 3 张表查完/);
});

test('连着两次都写不完：如实报 OUTPUT_TRUNCATED、可续跑，不再原地重试', async () => {
  const events: AgentEvent[] = [];
  // 脚本只有一份且每次都截断（ScriptedProvider 会重复最后一条）
  const scripts = [[{ type: 'text' as const, text: '又写到一半……' }, { type: 'done' as const, stopReason: 'length' }]];
  const { provider, runtime } = statsRuntime(scripts, events);
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });

  assert.equal(outcome.status, 'error');
  assert.equal(outcome.stop, 'max_output_tokens');
  assert.equal(outcome.error?.code, 'OUTPUT_TRUNCATED');
  assert.equal(provider.calls, 2, '只续一次；仍然截断就说明不是差一口气，再猜下去是原地打转');
  const errorEvent = events.find((e) => e.type === 'error');
  assert.ok(errorEvent && errorEvent.type === 'error');
  assert.equal(errorEvent.code, 'OUTPUT_TRUNCATED');
  assert.equal(errorEvent.retryable, true, '必须标可重试，界面才知道该给「继续」');
  assert.equal(errorEvent.stop, 'max_output_tokens', '这条回合没有 done 事件，stop 只能挂在 error 上带出去');
  assert.match(errorEvent.message, /最大输出 token 数/, '要说清改法，而不是只说失败了');
  assert.ok(events.some((e) => e.type === 'turn_usage'), '出错收场的回合也要定格状态条');
  assert.ok(!events.some((e) => e.type === 'done'), '没做完就不要发 done——否则界面又会写「已完成」');
});

test('done 事件分得清「说完了」与「什么都没返回」', async () => {
  const withText: AgentEvent[] = [];
  const said = statsRuntime([[{ type: 'text' as const, text: '查完了' }, { type: 'done' as const, stopReason: 'end_turn' }]], withText);
  const saidOutcome = await said.runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(saidOutcome.stop, 'end_turn');
  const saidDone = withText.find((e) => e.type === 'done');
  assert.ok(saidDone && saidDone.type === 'done');
  assert.equal(saidDone.stop, 'end_turn');

  const emptyEvents: AgentEvent[] = [];
  // 只有 usage 与 done：没正文、没调用。这就是「屏幕全空、图标转圈」那一档。
  const quiet = statsRuntime([[{ type: 'usage' as const, tokensIn: 10, tokensOut: 0 }, { type: 'done' as const, stopReason: 'end_turn' }]], emptyEvents);
  const emptyOutcome = await quiet.runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(emptyOutcome.status, 'done', '服务商层面确实正常结束了');
  assert.equal(emptyOutcome.stop, 'empty_response', '但模型什么都没给，不能混成 end_turn');
  const doneEvent = emptyEvents.find((e) => e.type === 'done');
  assert.ok(doneEvent && doneEvent.type === 'done');
  assert.equal(doneEvent.stop, 'empty_response', '界面靠这个字段决定要不要给「继续」，不能丢');
});

test('跑满步数上限是 max_steps error，不是「已完成」', async () => {
  const events: AgentEvent[] = [];
  const { provider, runtime } = statsRuntime(grindingScripts(2), events, { maxSteps: 2 });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.stop, 'max_steps', '最后一步工具结果尚未被模型消费');
  assert.equal(provider.calls, 2, '不能假装已经让模型消费最后一步结果');
  assert.equal(events.some((event) => event.type === 'done'), false);
  const errorEvent = events.find((event) => event.type === 'error');
  assert.ok(errorEvent && errorEvent.type === 'error');
  assert.equal(errorEvent.code, 'MAX_STEPS');
  assert.equal(errorEvent.stop, 'max_steps');
});

test('无步数上限跑完时仍然算 end_turn', async () => {
  const events: AgentEvent[] = [];
  const scripts = [
    [{ type: 'tool_call' as const, call: { id: 'c0', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT 1' } } }, { type: 'done' as const, stopReason: 'tool_use' }],
    [{ type: 'text' as const, text: '好了' }, { type: 'done' as const, stopReason: 'end_turn' }],
  ];
  const { runtime } = statsRuntime(scripts, events, { maxSteps: 0 });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.stop, 'end_turn');
});

// ---- 口径澄清（docs/28 C2）：停在执行之前，答复之后重写而不是照猜执行 ----

const readCall = (sql: string, id = 'r1'): import('../src/agent/types').ToolCall => ({ id, name: 'run_sql', args: { connectionId: 'c1', sql } });

const timeClarification = {
  id: '',
  kind: 'time' as const,
  key: 'time:orders',
  term: '最近 30 天',
  question: '按哪个时间口径统计？',
  options: [
    { id: 'col:orders.created_at', label: '下单时间', detail: 'orders.created_at', column: 'created_at', table: 'orders' },
    { id: 'col:orders.paid_at', label: '支付时间', detail: 'orders.paid_at', column: 'paid_at', table: 'orders' },
  ],
  allowFreeText: true,
};

test('澄清卡在工具执行之前弹出，选定口径后那步不执行、按口径重写', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: readCall('SELECT COUNT(*) FROM orders WHERE created_at >= ?') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'tool_call', call: readCall('SELECT COUNT(*) FROM orders WHERE paid_at >= ?', 'r2') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '口径：支付时间' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  const executed: string[] = [];
  let asked = 0;
  const context: Record<string, unknown> = {};
  const runtime = new AgentRuntime({
    provider,
    buildSystem: (run) => `system|${(run.context.caliberNotes ?? []).map((n) => `${n.term}=${n.column}`).join(',')}`,
    executeTool: async (call) => {
      executed.push(String(call.args.sql));
      return result();
    },
    detectClarification: async () => (asked++ === 0 ? timeClarification : undefined),
    requestClarification: async () => ({ kind: 'choice', optionId: 'col:orders.paid_at', remember: false }),
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'clar_1',
  });
  const outcome = await runtime.run({ ...baseInput, context, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  // 猜的那条 SQL 一条都没执行——澄清的意义就在于「先问再跑」
  assert.deepEqual(executed, ['SELECT COUNT(*) FROM orders WHERE paid_at >= ?']);
  const required = events.find((e) => e.type === 'clarification_required');
  assert.ok(required && required.type === 'clarification_required');
  assert.equal(required.id, 'clar_1', 'runtime 要补上事件 id，宿主按它路由答复');
  // 澄清不是工具事件：不该在工具卡片/审计里留下一条从没执行的「执行」
  const requiredIndex = events.findIndex((e) => e.type === 'clarification_required');
  const firstToolIndex = events.findIndex((e) => e.type === 'tool_result');
  assert.ok(requiredIndex >= 0 && firstToolIndex > requiredIndex, '澄清必须早于任何工具结果');
  const resolved = events.find((e) => e.type === 'clarification_resolved');
  assert.ok(resolved && resolved.type === 'clarification_resolved' && resolved.answer.kind === 'choice');
  // 口径进了会话上下文，重写那一次模型必须看得见
  assert.equal(provider.requests.length, 3);
  const rewritten = provider.requests[1]?.context?.caliberNotes?.[0]?.column ?? '';
  assert.match(rewritten, /paid_at/);
  const injected = provider.requests[1]?.messages.find((m) => m.role === 'user' && m.content.startsWith('[系统] '));
  assert.ok(injected, '要有一条 [系统] 口径提示，且不能顶掉用户原话');
  assert.match(injected.content, /paid_at/);
  assert.ok(provider.requests[1]?.messages.some((m) => m.role === 'user' && m.content === baseInput.userText));
  assert.equal((context.caliberNotes as unknown[] | undefined)?.length, 1, '同一口径只能记一条：重复 push 会让提示词念两遍');
});

test('取消澄清不改任何口径，按模型原意照常执行', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: readCall('SELECT 1') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '好了' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  let executed = 0;
  const context: Record<string, unknown> = {};
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    detectClarification: async () => timeClarification,
    requestClarification: async () => ({ kind: 'cancel' }),
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'clar_2',
  });
  const outcome = await runtime.run({ ...baseInput, context, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 1, '取消不是失败，原意照常执行');
  assert.equal(context.caliberNotes, undefined);
  assert.equal(provider.requests.length, 2, '取消后不该再让模型重写一遍');
  assert.equal(events.some((e) => e.type === 'error'), false, '取消不能在界面上留下红色错误');
});

test('同一个 key 一个回合只问一次，取消后不再追问', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: readCall('SELECT 1', 'a') }, { type: 'tool_call', call: readCall('SELECT 2', 'b') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '好了' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  let asked = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    detectClarification: async () => {
      asked++;
      return timeClarification;
    },
    requestClarification: async () => ({ kind: 'cancel' }),
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: () => {},
    generateId: () => 'clar_3',
  });
  await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(asked, 1, '一次取消就关掉本回合余下的澄清，否则每一步都在追着一个已拒答的口径问');
});

test('宿主没有澄清能力时行为与改造前一致', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: readCall('SELECT 1') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '好了' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  const events: AgentEvent[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    emit: (event) => events.push(event),
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    generateId: () => 'x',
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 1);
  assert.equal(events.some((e) => e.type === 'clarification_required'), false);
});

test('等答复失败时按原意继续，不卡住回合', async () => {
  const provider = new ScriptedProvider([
    [{ type: 'tool_call', call: readCall('SELECT 1') }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: '好了' }, { type: 'done', stopReason: 'end_turn' }],
  ]);
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    detectClarification: async () => timeClarification,
    requestClarification: async () => {
      throw new Error('客户端断了');
    },
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: () => {},
    generateId: () => 'clar_4',
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(executed, 1);
});

test('计划级审批：≥3 写时附 plan，批准 planId 后非破坏性步骤免审、破坏性步骤仍逐条确认', async () => {
  // 四条写：两支 UPDATE（非破坏性）+ 一支 DELETE（destructive）+ 一支 UPDATE（验证放权保持）。
  const calls: ToolCall[] = [
    { id: 'p1', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE orders SET a = 1 WHERE id = 1' } },
    { id: 'p2', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE orders SET a = 2 WHERE id = 2' } },
    { id: 'p3', name: 'run_sql', args: { connectionId: 'c1', sql: 'DELETE FROM orders WHERE id = 3' } },
    { id: 'p4', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE orders SET a = 4 WHERE id = 4' } },
  ];
  const provider = new ScriptedProvider([
    [...calls.map((call) => ({ type: 'tool_call' as const, call })), { type: 'done' as const, stopReason: 'tool_use' as const }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' as const }],
  ]);
  const events: AgentEvent[] = [];
  const required: ApprovalPayload[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async (payload) => {
      required.push(payload);
      // p3 是破坏性 DELETE：用户只点「仅此一次」，不批准整个计划。
      // 计划中的非破坏性步骤（本例没有在 p3 时出现）才带 planId 放权——
      // 现实中 p3 是破坏性的，不会带 planId，p4 因而仍然要审批。
      return { decision: 'allow', scope: 'once' };
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  // 四条都是非破坏性 UPDATE：p1/p2 无计划、p3 起累计满 3 写开始附带计划。
  // p3/p4 的审批载荷带 plan，但用户没批准计划 → 全部逐条确认并执行。
  assert.equal(required.length, 4);
  assert.equal(executed, 4);
  const planPayload = required[2];
  assert.ok(planPayload.plan, '第三次写审批应携带计划');
  assert.equal(planPayload.plan!.total, 3);
  assert.equal(planPayload.plan!.index, 3);
  assert.equal(planPayload.plan!.steps.every((s) => !s.destructive), true);
  // 事件流里的计划摘要可见。
  assert.ok(events.some((e) => e.type === 'approval_required' && e.plan?.steps.length === 3));
});

test('计划级审批：批准 planId 后非破坏性步骤免审、破坏性步骤仍逐条确认', async () => {
  // 四条写的前三条带计划（第 3 条是 CREATE TABLE，非破坏性），用户在 p3 批准整个计划；
  // p4 是 UPDATE（非破坏性）→ 免审执行；随后 p5 是 DROP（破坏性）→ 仍需审批。
  const calls: ToolCall[] = [
    { id: 'p1', name: 'run_sql', args: { connectionId: 'c1', sql: 'INSERT INTO t VALUES (1)' } },
    { id: 'p2', name: 'run_sql', args: { connectionId: 'c1', sql: 'INSERT INTO t VALUES (2)' } },
    { id: 'p3', name: 'run_sql', args: { connectionId: 'c1', sql: 'CREATE TABLE u (id INT)' } },
    { id: 'p4', name: 'run_sql', args: { connectionId: 'c1', sql: 'UPDATE u SET id = 1 WHERE id = 1' } },
    { id: 'p5', name: 'run_sql', args: { connectionId: 'c1', sql: 'DROP TABLE u' } },
  ];
  const provider = new ScriptedProvider([
    [...calls.map((call) => ({ type: 'tool_call' as const, call })), { type: 'done' as const, stopReason: 'tool_use' as const }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' as const }],
  ]);
  const events: AgentEvent[] = [];
  const required: ApprovalPayload[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return result();
    },
    requestApproval: async (payload) => {
      const destructive = payload.plan?.steps.find((s) => s.destructive && s.summary === payload.summary);
      // p3（CREATE TABLE，非破坏性）带计划时用户批准整个计划。
      if (payload.plan && !destructive && payload.plan.steps.length === 3) {
        return { decision: 'allow', scope: 'once', planId: payload.plan.planId };
      }
      required.push(payload);
      return { decision: 'allow', scope: 'once' };
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  // p1/p2 无计划（累计 1/2 写）；p3 批准计划；p4 非破坏性免审；p5（DROP）破坏性仍问。
  assert.equal(required.length, 3);
  assert.equal(executed, 5);
  assert.deepEqual(required.map((p) => (p.plan?.steps.find((s) => s.summary === p.summary)?.destructive ? 'destructive' : 'other')), ['other', 'other', 'destructive']);
  // 计划批准的 planId 确实生效：p4 没有新审批，而 p5 又来了。
  assert.ok(events.some((e) => e.type === 'approval_resolved' && 'planId' in e && e.planId));
});

test('审批疲劳：本回合 ≥5 次确认后，后续审批带 fatigued 标记', async () => {
  const writeSql = (id: number) => `UPDATE t SET a = ${id} WHERE id = ${id}`;
  const calls: ToolCall[] = Array.from({ length: 7 }, (_, i) => ({ id: `f${i}`, name: 'run_sql', args: { connectionId: 'c1', sql: writeSql(i + 1) } }));
  const provider = new ScriptedProvider([
    [...calls.map((call) => ({ type: 'tool_call' as const, call })), { type: 'done' as const, stopReason: 'tool_use' as const }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' as const }],
  ]);
  const events: AgentEvent[] = [];
  const fatigueFlags: (boolean | undefined)[] = [];
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => result(),
    requestApproval: async (payload) => {
      fatigueFlags.push(payload.fatigued);
      return { decision: 'allow', scope: 'once' };
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(fatigueFlags.length, 7);
  // 前 5 次未标记；第 6 次起 fatigued=true（approvalsThisTurn >= 5）。
  assert.deepEqual(fatigueFlags.slice(0, 5), [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(fatigueFlags[5], true);
  assert.equal(fatigueFlags[6], true);
  // 事件流里 approval_required 在第 6 次起带 fatigued。
  const eventsWithFatigue = events.filter((e): e is Extract<AgentEvent, { type: 'approval_required' }> => e.type === 'approval_required' && 'fatigued' in e && e.fatigued === true);
  assert.equal(eventsWithFatigue.length, 2);
});
