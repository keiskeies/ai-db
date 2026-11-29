import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/agent/runtime';
import { BUDGET_APPROVAL_TOOL } from '../src/agent/types';
import type { AgentEvent, AgentRuntimeDeps, LlmProvider, ProviderEvent, ProviderRequest, ToolCall, ToolResult } from '../src/agent/types';

class ScriptedProvider implements LlmProvider {
  id = 'scripted';
  label = 'Scripted';
  calls = 0;
  constructor(private scripts: ProviderEvent[][]) {}
  async *stream(_req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const script = this.scripts[Math.min(this.calls, this.scripts.length - 1)];
    this.calls++;
    for (const event of script) yield event;
  }
}

/** 只读调用：在 ask 档位下本身不触发审批，弹出来的只可能是预算。 */
function readCall(id: string): ToolCall {
  return { id, name: 'run_sql', args: { connectionId: 'c1', sql: `SELECT ${id}` } };
}

function ok(): ToolResult {
  return { ok: true, summary: 'ok', data: { rows: [] }, meta: { durationMs: 1 } };
}

const baseInput = {
  sessionId: 's1',
  userText: 'count orders',
  mode: 'ask' as const,
  environment: 'dev' as const,
  connectionReadonly: false,
  history: [],
  context: {},
};

/** 第一步要工具、第二步收尾。token 在第一步就记满，正好卡在要动工具的那一刻。 */
function twoStepScripts(call: ToolCall, tokensIn: number, tokensOut: number): ProviderEvent[][] {
  return [
    [{ type: 'tool_call', call }, { type: 'usage', tokensIn, tokensOut }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'tool_call', call: { ...call, id: `${call.id}_b` } }, { type: 'usage', tokensIn, tokensOut }, { type: 'done', stopReason: 'tool_use' }],
    [{ type: 'text', text: 'done' }, { type: 'done', stopReason: 'end_turn' }],
  ];
}

function harness(
  scripts: ProviderEvent[][],
  overrides: Partial<AgentRuntimeDeps> = {},
  decide: (name: string) => { decision: 'allow' | 'deny'; scope: 'once' | 'session' | 'always' } = () => ({
    decision: 'allow' as const,
    scope: 'once' as const,
  }),
) {
  const events: AgentEvent[] = [];
  const approvals: { name: string; args: unknown }[] = [];
  let executed = 0;
  const provider = new ScriptedProvider(scripts);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return ok();
    },
    requestApproval: async (payload) => {
      approvals.push({ name: payload.call.name, args: payload.call.args });
      return decide(payload.call.name);
    },
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
    ...overrides,
  });
  return { runtime, events, approvals, provider, executed: () => executed };
}

test('turn budget pauses before the first tool call and asks', async () => {
  const { runtime, events, approvals } = harness(twoStepScripts(readCall('a'), 600, 500), { turnTokenBudget: 1000 });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  // 预算审批走的是审批通道，但不是任何真实工具
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].name, BUDGET_APPROVAL_TOOL);
  assert.deepEqual(approvals[0].args, { budgetScope: 'turn', usedTokens: 1100, budgetTokens: 1000 });
  const required = events.find((e) => e.type === 'approval_required');
  assert.ok(required && required.type === 'approval_required' && required.call.tool === BUDGET_APPROVAL_TOOL);
  assert.ok(required.type === 'approval_required' && required.call.risk === 'read');
});

test('denying the budget prompt stops the turn without executing anything', async () => {
  // 验收①：超限可停。而且停在这里 = 一个工具都没跑，写操作不会「先做了再问」
  const events: AgentEvent[] = [];
  let executed = 0;
  const runtime = new AgentRuntime({
    provider: new ScriptedProvider(twoStepScripts(readCall('a'), 600, 500)),
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return ok();
    },
    requestApproval: async () => ({ decision: 'deny', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'x',
    now: () => Date.now(),
    turnTokenBudget: 1000,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'aborted');
  assert.equal(executed, 0);
  // 事由要说清是预算；cause 仍是 user——他确实点了一下「停止本回合」，
  // 因此网关不会写续跑检查点、也不会事后许诺「可以继续」。
  const stop = events.find((e) => e.type === 'aborted');
  assert.ok(stop && stop.type === 'aborted');
  assert.equal(stop.cause, 'user');
  assert.ok(stop.reason.includes('已按你的选择停止'));
  assert.ok(stop.reason.includes('单回合预算'));
  // 事由同时随结果交出去：宿主把它作为 system 消息落库，弹窗关掉之后记录里仍看得见是谁叫的停
  assert.equal(outcome.abortReason, stop.reason);
});

test('continuing the budget prompt clears it for the rest of the turn', async () => {
  let asked = 0;
  let executed = 0;
  const runtime = new AgentRuntime({
    provider: new ScriptedProvider(twoStepScripts(readCall('a'), 600, 500)),
    buildSystem: () => 'system',
    executeTool: async () => {
      executed++;
      return ok();
    },
    requestApproval: async () => {
      asked++;
      return { decision: 'allow', scope: 'once' };
    },
    emit: () => {},
    generateId: () => 'x',
    now: () => Date.now(),
    turnTokenBudget: 1000,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(asked, 1, '「继续本回合」之后不应逐步追问');
  assert.equal(executed, 2);
});

test('session budget counts tokens already stored on the session', async () => {
  // 基准从会话累计起算：本回合又烧了 1100，200+1100 才越过 1000
  const { runtime, approvals } = harness(twoStepScripts(readCall('a'), 600, 500), {
    sessionTokenBudget: 1000,
    sessionTokensUsed: 200,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0].args, { budgetScope: 'session', usedTokens: 1300, budgetTokens: 1000 });
});

test('a session-scoped allow keeps quiet on the next turn', async () => {
  const sessionAllowed = new Set<string>();
  const first = harness(twoStepScripts(readCall('a'), 600, 500), { sessionTokenBudget: 1000 }, () => ({
    decision: 'allow' as const,
    scope: 'session' as const,
  }));
  await first.runtime.run({ ...baseInput, sessionAllowed, alwaysAllowed: new Set() });
  assert.equal(first.approvals.length, 1);
  assert.ok(sessionAllowed.has('budget:session'));

  const second = harness(twoStepScripts(readCall('b'), 600, 500), { sessionTokenBudget: 1000 });
  await second.runtime.run({ ...baseInput, sessionAllowed, alwaysAllowed: new Set() });
  assert.equal(second.approvals.length, 0, '同一档预算在会话内免问后不该再弹');
});

test('no budget configured means no prompt at all', async () => {
  const { runtime, approvals, executed } = harness(twoStepScripts(readCall('a'), 9_999, 9_999));
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(outcome.status, 'done');
  assert.equal(approvals.length, 0);
  assert.equal(executed(), 2);
});

test('会话累计已超限时，回合开口之前就先问', async () => {
  // 基准已经越过预算：此时一次模型调用都还没发，问一句的成本最低，
  // 而且用户选「停止」时这一回合一个字都不会烧掉。
  const { runtime, approvals } = harness(twoStepScripts(readCall('a'), 10, 10), {
    sessionTokenBudget: 1000,
    sessionTokensUsed: 1200,
  });
  const outcome = await runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(approvals.length, 1);
  // 报的是纯会话累计 1200，不是 1200+20：说明问发生在烧 token 之前，而不是回合中段那道检查点
  assert.deepEqual(approvals[0].args, { budgetScope: 'session', usedTokens: 1200, budgetTokens: 1000 });
  assert.equal(outcome.status, 'done', '没选停止时不该有中止结果');
});

test('开口前的会话预算问停：停 = 零消耗，继续 = 正常跑完', async () => {
  const stopped = harness(twoStepScripts(readCall('a'), 10, 10), { sessionTokenBudget: 1000, sessionTokensUsed: 1200 }, () => ({
    decision: 'deny' as const,
    scope: 'once' as const,
  }));
  const out = await stopped.runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(out.status, 'aborted');
  assert.equal(stopped.provider.calls, 0);
  assert.equal(stopped.executed(), 0);
  assert.equal(out.usage.tokensIn, 0, '停下来的回合不该留下用量');
  const abort = stopped.events.find((e) => e.type === 'aborted');
  assert.ok(abort && abort.type === 'aborted');
  assert.equal(abort.cause, 'user');
  assert.ok(abort.reason.includes('本会话累计已用'));

  // 「继续本回合」只放行这一次回合：下一回合仍会再问，否则预算等于只生效一次
  const kept = harness(twoStepScripts(readCall('a'), 10, 10), { sessionTokenBudget: 1000, sessionTokensUsed: 1200 });
  const keptOutcome = await kept.runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(kept.approvals.length, 1);
  assert.equal(keptOutcome.status, 'done');
  const again = harness(twoStepScripts(readCall('b'), 10, 10), { sessionTokenBudget: 1000, sessionTokensUsed: 1200 });
  await again.runtime.run({ ...baseInput, sessionAllowed: new Set(), alwaysAllowed: new Set() });
  assert.equal(again.approvals.length, 1, '仅本回合的放行不该带到下一回合');
});
