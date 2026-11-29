import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRuntime } from '../src/agent/runtime';
import type {
  AgentEvent,
  LlmProvider,
  ProviderEvent,
  ProviderRequest,
  ToolCall,
  ToolResult,
} from '../src/agent/types';
import type { Clarification, ClarificationAnswer } from '../src/agent/clarify';

/**
 * C2 口径澄清在 runtime 里的两条硬保证（docs/30 §6 ①③）。
 *
 * 界面能证明「卡片出现了」，证明不了「卡片出现的那一刻什么都还没干」——
 * 而①「先问再执行」恰恰是时序命题：SQL 一旦先跑起来，卡片再漂亮也只是事后通知。
 * 所以这里用剧本模型把事件顺序钉住，不依赖真实模型愿不愿意问。
 */

class ScriptedProvider implements LlmProvider {
  id = 'scripted';
  label = 'Scripted';
  calls = 0;
  /** 每次模型调用收到的消息快照：用来查「带口径重算」时喂回去的是什么。 */
  prompts: ProviderRequest[] = [];
  constructor(private scripts: ProviderEvent[][]) {}
  async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    this.prompts.push(req);
    const script = this.scripts[Math.min(this.calls, this.scripts.length - 1)];
    this.calls++;
    for (const event of script) yield event;
  }
}

/** 模型猜着写的那条 SQL：没有口径时它自己挑了 amount_cents，且不带 WHERE。 */
function guessedCall(): ToolCall {
  return { id: 'guess', name: 'run_sql', args: { connectionId: 'c1', sql: 'SELECT SUM(amount_cents) AS value FROM ship_orders' } };
}

/** 拿到口径之后该重写的 SQL。 */
function caliberCall(): ToolCall {
  return { id: 'caliber', name: 'run_sql', args: { connectionId: 'c1', sql: "SELECT SUM(amount_cents) AS value FROM ship_orders WHERE status IN ('paid', 'shipped', 'delivered', 'completed')" } };
}

function ok(): ToolResult {
  return { ok: true, summary: 'ok', data: { rows: [] }, meta: { durationMs: 1 } };
}

const card: Clarification = {
  id: '',
  kind: 'status',
  key: 'status:ship_orders.status',
  term: '有效',
  question: '「有效」按哪几个状态算？',
  options: [
    { id: 'status:ship_orders.status.有效', label: '有效（paid/shipped/delivered/completed）', detail: '含未完结', table: 'ship_orders', column: 'status', values: ['paid', 'shipped', 'delivered', 'completed'] },
    { id: 'status:ship_orders.status.有效:strict', label: '仅已完成（delivered/completed）', detail: '只看完结单', table: 'ship_orders', column: 'status', values: ['delivered', 'completed'] },
  ],
  allowFreeText: true,
};

const userText = '统计有效订单的金额合计';

/**
 * 每次跑都要新的 context 对象：runtime 会把确认下来的口径写回 input.context.caliberNotes
 * （离线 provider 的 buildSystem 按引用读它），共用一个 context 会让上一条用例的口径
 * 漏进下一条的 askedKeys，把卡直接吞掉。
 */
function runInput(context: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    userText,
    mode: 'ask' as const,
    environment: 'dev' as const,
    connectionReadonly: false,
    history: [],
    context,
    sessionAllowed: new Set<string>(),
    alwaysAllowed: new Set<string>(),
  };
}

function harness(scripts: ProviderEvent[][]) {
  const events: AgentEvent[] = [];
  const detected: number[] = [];
  const executed: string[] = [];
  let resolveAnswer: ((a: ClarificationAnswer) => void) | undefined;
  let asked = 0;
  const provider = new ScriptedProvider(scripts);
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    executeTool: async (call) => {
      executed.push(String((call.args as { sql?: string }).sql ?? call.name));
      return ok();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    now: () => Date.now(),
    detectClarification: async () => {
      detected.push(1);
      return card;
    },
    // 答复由测试放行：卡片挂着的时候 runtime 必须一步都不往下走
    requestClarification: () => {
      asked += 1;
      return new Promise<ClarificationAnswer>((resolve) => {
        resolveAnswer = resolve;
      });
    },
  });
  return {
    runtime,
    events,
    executed,
    detected,
    provider,
    asked: () => asked,
    answerWith: (a: ClarificationAnswer) => {
      resolveAnswer?.(a);
      resolveAnswer = undefined;
    },
  };
}

/** 一步要工具、一步收尾。 */
function scripts(...calls: ToolCall[][]): ProviderEvent[][] {
  const steps: ProviderEvent[][] = calls.map((group) => [
    ...group.map((call) => ({ type: 'tool_call', call }) as ProviderEvent),
    { type: 'done', stopReason: 'tool_use' },
  ]);
  steps.push([{ type: 'text', text: '合计完成' }, { type: 'done', stopReason: 'end_turn' }]);
  return steps;
}

test('澄清卡出现在任何工具卡片之前：①停在执行之前', async () => {
  const h = harness(scripts([guessedCall()]));
  const running = h.runtime.run(runInput());
  await waitFor(() => h.asked() === 1);
  // 卡片挂着的时候：既没有 tool_call 事件，也没有一次工具执行
  assert.equal(h.events.some((e) => e.type === 'tool_call'), false, '弹出澄清卡时不该已经发出工具卡片');
  assert.deepEqual(h.executed, [], '弹出澄清卡时不该执行过任何工具');
  const required = h.events.find((e) => e.type === 'clarification_required');
  assert.ok(required && required.type === 'clarification_required');
  assert.equal(required.kind, 'status');
  assert.equal(required.key, card.key);
  h.answerWith({ kind: 'choice', optionId: card.options[0].id, remember: true });
  const outcome = await running;
  assert.equal(outcome.status, 'done');
});

test('选定口径后猜的 SQL 不执行，带口径重写一条', async () => {
  const h = harness(scripts([guessedCall()], [caliberCall()]));
  const running = h.runtime.run(runInput());
  await waitFor(() => h.asked() === 1);
  h.answerWith({ kind: 'choice', optionId: card.options[0].id, remember: true });
  const outcome = await running;
  assert.equal(outcome.status, 'done');
  assert.equal(h.executed.includes(String(guessedCall().args.sql)), false, '猜着写的 SQL 不该被执行');
  assert.ok(
    h.executed.some((sql) => sql.includes("IN ('paid', 'shipped', 'delivered', 'completed')")),
    `应当按选定口径执行一次，实际执行：${JSON.stringify(h.executed)}`,
  );
  // 口径进了上下文：宿主按 context.caliberNotes 落会话口径与写词典
  const fed = h.provider.prompts.at(-1)!.messages.map((m) => String(m.content ?? '')).join('\n');
  assert.ok(fed.includes('口径已由用户确认'), '重算时要把口径作为系统提示回灌');
  assert.ok(fed.includes("IN ('paid', 'shipped', 'delivered', 'completed')"), '回灌的要机读WHERE，不只是中文label');
  assert.ok(fed.includes('刚才那一步没有执行'), '要明说猜的那步没跑，否则模型会以为已经查过');
});

test('取消澄清不改变行为：照模型原意执行，也不再追问', async () => {
  const h = harness(scripts([guessedCall()], [guessedCall()]));
  const running = h.runtime.run(runInput());
  await waitFor(() => h.asked() === 1);
  h.answerWith({ kind: 'cancel' });
  const outcome = await running;
  assert.equal(outcome.status, 'done');
  assert.ok(h.executed.includes(String(guessedCall().args.sql)), '取消不是失败，原样的 SQL 照常执行');
  assert.equal(h.asked(), 1, '取消之后这一回合不该再弹卡');
  const resolved = h.events.find((e) => e.type === 'clarification_resolved');
  assert.ok(resolved && resolved.type === 'clarification_resolved');
  assert.equal(resolved.answer.kind, 'cancel');
});

test('同一回合同一口径只问一次；已确认的口径不会再弹', async () => {
  // 检测函数每步都返回同一张卡：askedKeys 必须挡住第二次
  const h = harness(scripts([guessedCall()], [caliberCall()], [caliberCall()]));
  const running = h.runtime.run(runInput());
  await waitFor(() => h.asked() === 1);
  h.answerWith({ kind: 'choice', optionId: card.options[0].id, remember: true });
  const outcome = await running;
  assert.equal(outcome.status, 'done');
  assert.equal(h.asked(), 1, '同 key 的口径这一回合只问一次');
  assert.ok(h.detected.length >= 2, '检测每步都跑，拦住的是弹卡');
});

test('口径来自会话上下文时不再询问：askedKeys 用 context.caliberNotes 预填', async () => {
  const h = harness(scripts([caliberCall()]));
  const outcome = await h.runtime.run(
    runInput({ caliberNotes: [{ key: card.key, term: '有效', label: '有效（paid/shipped/delivered/completed）', kind: 'status', source: 'session' }] }),
  );
  assert.equal(outcome.status, 'done');
  assert.equal(h.asked(), 0, '会话里早确认过的口径不该再问');
  assert.equal(h.executed.length, 1, '有口径就直接执行，不空转');
});

test('宿主送不出卡片时按原意执行，不卡死', async () => {
  const events: AgentEvent[] = [];
  const executed: string[] = [];
  const runtime = new AgentRuntime({
    provider: new ScriptedProvider(scripts([guessedCall()])),
    buildSystem: () => 'system',
    executeTool: async (call) => {
      executed.push(String((call.args as { sql?: string }).sql));
      return ok();
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' }),
    emit: (event) => events.push(event),
    generateId: () => 'x',
    detectClarification: async () => card,
    requestClarification: async () => {
      throw new Error('界面没接上');
    },
  });
  const outcome = await runtime.run(runInput());
  assert.equal(outcome.status, 'done');
  assert.equal(executed.length, 1, '问不出去时宁可照原意执行');
  // required 已经发出去了，界面上那张卡正停在「等你选」。这里必须补一个取消答复，
  // 否则回合都结束了卡片还挂着 awaiting（用户看到的就是「问了我一句然后卡住」）。
  const resolved = events.find((e) => e.type === 'clarification_resolved');
  assert.ok(resolved && resolved.type === 'clarification_resolved', '送不出去也要把卡片收掉');
  assert.equal(resolved.answer.kind, 'cancel');
});

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > ms) throw new Error('等待超时：澄清检查点没有到达');
    await new Promise((r) => setTimeout(r, 5));
  }
}
