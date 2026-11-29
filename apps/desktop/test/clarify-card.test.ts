import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import type { AgentMessageBlock, Clarification } from '@aidb/core';
import { groupTools, turnFromBlocks, turnFromLive, type LiveTurnLike, type TimelineItem } from '../src/lib/agentTimeline';

/**
 * C2 口径澄清卡在渲染层与 store 的落点（docs/30 §5）。
 *
 * 钉的是四件容易回退的事：
 * 1. 卡片在**对话流里**它被问出的那一格，不在弹层、也不被折进「执行过程」；
 * 2. 答完之后卡片不消失，历史回合回看还能看到当时选了什么；
 * 3. 回合被中止、resolved 永远不来时，卡片留在原地而不是凭空消失；
 * 4. 点击先本地落答案再发 HTTP（否则表现为「点了没反应」），两张卡未答完时状态仍是「等用户」。
 */

const card = (over: Partial<Clarification> = {}): Clarification => ({
  id: 'clar_1',
  kind: 'time',
  key: 'time:orders',
  term: '最近 30 天',
  question: '按哪个时间口径统计？',
  options: [
    { id: 'col:orders.created_at', label: '下单时间', detail: 'orders.created_at', sampleSql: 'COUNT(*) ... created_at', table: 'orders', column: 'created_at' },
    { id: 'col:orders.paid_at', label: '支付时间', detail: 'orders.paid_at', sampleSql: 'COUNT(*) ... paid_at', table: 'orders', column: 'paid_at' },
  ],
  allowFreeText: true,
  ...over,
});

const text = (t: string, step: number): AgentMessageBlock => ({ type: 'text', text: t, step });
const call = (callId: string): AgentMessageBlock => ({ type: 'tool_call', callId, tool: 'run_sql', args: { sql: 'select 1' } });
const clarifyBlock = (answer?: AgentMessageBlock['answer']): AgentMessageBlock => ({ type: 'clarification', clarification: card(), ...(answer ? { answer } : {}) });
const kinds = (view: ReturnType<typeof turnFromBlocks>) => view.entries.map((entry) => entry.kind);

test('落库回合：澄清卡排在问出它的那一步原位，答过的带着答案', () => {
  const view = turnFromBlocks([text('我先看订单表', 1), clarifyBlock({ kind: 'choice', optionId: 'col:orders.paid_at', remember: true }), call('c1'), text('按支付时间算是 1.2 万单。', 2)]);
  assert.deepEqual(kinds(view), ['text', 'clarify', 'tool', 'text']);
  const entry = view.entries[1];
  assert.ok(entry && entry.kind === 'clarify');
  assert.equal(entry.answer?.kind, 'choice', '答案落库了才能回看出处');
  assert.equal(entry.live, undefined, '落库的卡不是 live 卡，渲染成只读');
  assert.equal(view.stepped, true, '只有澄清卡的回合也算「有分段」，不能退回旧版分堆渲染');
});

test('澄清卡不折进「执行过程」：它是对话，不是可折叠的执行细节', () => {
  const view = turnFromBlocks([text('先看表', 1), clarifyBlock(), call('c1')]);
  const groups = groupTools(view.entries);
  assert.deepEqual(groups.map((group) => (group.kind === 'tools' ? `tools:${group.calls.length}` : group.entry.kind)), ['text', 'clarify', 'tools:1']);
});

const live = (over: Partial<LiveTurnLike> = {}): LiveTurnLike => ({
  text: '',
  thinking: '',
  tools: [],
  timeline: [] as TimelineItem[],
  stream: '',
  streamThinking: '',
  plan: [],
  clarifications: [],
  ...over,
});

test('live 回合：卡片挂在时间线原位并标记 live（才可点）', () => {
  const view = turnFromLive(
    live({
      tools: [{ callId: 'c1', tool: 'run_sql', args: {}, status: 'ok' }],
      timeline: [{ kind: 'text', text: '我先看订单表', step: 1 }, { kind: 'clarify', clarificationId: 'clar_1' }, { kind: 'tool', callId: 'c1' }],
      clarifications: [{ id: 'clar_1', clarification: card() }],
    }),
  );
  assert.deepEqual(kinds(view), ['text', 'clarify', 'tool']);
  const entry = view.entries[1];
  assert.ok(entry && entry.kind === 'clarify');
  assert.equal(entry.live, true);
  assert.equal(entry.answer, undefined, '没答之前没有答案，不能显示成已选');
});

test('模型一句正文没说就要工具：只有澄清卡的 live 回合也是分段的，卡片才可点', () => {
  // 这是「点了没反应」的根因场景：没有 step_text/step_thinking 时 stepped=false，
  // 回合退回旧版外壳，卡片被挪到「执行过程」之后且不接 onAnswer ——
  // 回合一直停在「等你选」，而界面上那张卡谁都点不动。
  const view = turnFromLive(
    live({
      timeline: [{ kind: 'clarify', clarificationId: 'clar_1' }],
      clarifications: [{ id: 'clar_1', clarification: card() }],
    }),
  );
  assert.equal(view.stepped, true, '只有澄清卡的 live 回合也算分段，不能退回旧版分堆渲染');
  assert.deepEqual(kinds(view), ['clarify']);
  assert.equal((view.entries[0] as { live?: boolean }).live, true, '标记 live 才会拿到 onAnswer');
});

test('回合中止后 resolved 没来：卡片留在原地而不是消失', () => {
  // 中止清扫会把服务端的 pending 直接按 cancel 结算，但 SSE 也可能已经断了。
  // 无论哪种，界面上都不能出现「问了我一句然后什么都没发生」。
  const view = turnFromLive(
    live({
      timeline: [{ kind: 'text', text: '我先看订单表', step: 1 }, { kind: 'clarify', clarificationId: 'clar_1' }],
      clarifications: [{ id: 'clar_1', clarification: card() }],
    }),
  );
  assert.deepEqual(kinds(view), ['text', 'clarify']);
});

// ---- store：事件 → 状态 → POST ----

type Route = { status?: number; body?: unknown; hold?: boolean };
const installed = await (async () => {
  const routes = new Map<string, Route>();
  const pending = new Map<string, { resolve: (value: Response) => void }>();
  const calls: string[] = [];
  globalThis.location = { hash: '#token=t', pathname: '/', search: '' } as unknown as Location;
  globalThis.history = { replaceState() {} } as unknown as History;
  const mem = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  } as unknown as Storage;
  globalThis.EventSource = class {
    addEventListener() {}
    close() {}
  } as unknown as typeof EventSource;
  globalThis.fetch = (async (input: any) => {
    const path = String(input);
    const route = routes.get(path) ?? { status: 200, body: { ok: true } };
    calls.push(path);
    if (route.hold) {
      // 按住这条响应：模拟「POST 还在飞，SSE 先一步把答案带回来」的竞态
      return new Promise<Response>((resolve) => pending.set(path, { resolve }));
    }
    return new Response(JSON.stringify(route.body ?? { ok: true }), { status: route.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const store = await import('../src/store');
  return { store, routes, pending, calls };
})();

const { useApp } = installed.store;
const state = () => useApp.getState();

const liveTurn = () => ({
  generation: 7,
  userText: '最近 30 天订单额趋势',
  text: '',
  thinking: '',
  tools: [],
  timeline: [] as TimelineItem[],
  clarifications: [],
  stream: '',
  streamThinking: '',
  plan: [],
  memories: [],
  status: 'streaming' as const,
  startedAt: Date.now(),
  lastEventAt: Date.now(),
  tokensIn: 0,
  tokensOut: 0,
  steps: 1,
  modelCalls: 1,
});

const required = (id: string) => ({ type: 'clarification_required' as const, ...card({ id }) });

beforeEach(() => {
  useApp.setState({ live: liveTurn(), approval: undefined, approvalQueue: [], toasts: [], agentSessionId: 's1' });
  installed.routes.clear();
});

test('澄清事件把卡片放进时间线，并把回合切成「等用户」', () => {
  state().handleAgentEvent(required('clar_1'));
  assert.equal(state().live?.status, 'awaiting');
  assert.deepEqual(state().live?.clarifications.map((item) => item.id), ['clar_1']);
  assert.deepEqual(state().live?.timeline, [{ kind: 'clarify', clarificationId: 'clar_1' }]);

  // 澄清不是工具事件：不该往 tools 里塞一条从没执行的调用
  assert.deepEqual(state().live?.tools, []);
});

test('点击先本地落答案再发 HTTP：不等 SSE 就能变成已答状态', async () => {
  state().handleAgentEvent(required('clar_1'));
  installed.routes.set('/api/agent/clarifications/clar_1', { status: 200, body: { ok: true } });
  const inflight = state().resolveClarification('clar_1', { kind: 'choice', optionId: 'col:orders.paid_at', remember: true });
  assert.deepEqual(state().live?.clarifications[0]?.answer, { kind: 'choice', optionId: 'col:orders.paid_at', remember: true }, '点击当场就要有反馈');
  assert.equal(state().live?.status, 'streaming', '没有待答的卡了，状态该回运行中');
  await inflight;
  assert.ok(installed.calls.includes('/api/agent/clarifications/clar_1'));
});

test('两张卡：答完第一张仍保持「等用户」，第二张答完才回运行中', async () => {
  state().handleAgentEvent(required('clar_1'));
  state().handleAgentEvent(required('clar_2'));
  assert.deepEqual(state().live?.clarifications.map((item) => item.id), ['clar_1', 'clar_2']);
  installed.routes.set('/api/agent/clarifications/clar_1', { status: 200, body: { ok: true } });
  await state().resolveClarification('clar_1', { kind: 'free_text', text: '按退款后净额', remember: false });
  assert.equal(state().live?.status, 'awaiting', '还有一张没答，不能闪回运行中');
  installed.routes.set('/api/agent/clarifications/clar_2', { status: 200, body: { ok: true } });
  await state().resolveClarification('clar_2', { kind: 'cancel' });
  assert.equal(state().live?.status, 'streaming');
  assert.deepEqual(state().live?.clarifications.map((item) => item.answer?.kind), ['free_text', 'cancel'], '取消也是一次如实的答复，要留在卡上');
});

test('SSE 的 resolved 与本地点击幂等：迟到的事件不会重复改状态', async () => {
  state().handleAgentEvent(required('clar_1'));
  installed.routes.set('/api/agent/clarifications/clar_1', { status: 200, body: { ok: true } });
  await state().resolveClarification('clar_1', { kind: 'choice', optionId: 'col:orders.created_at', remember: false });
  state().handleAgentEvent({ type: 'clarification_resolved', id: 'clar_1', answer: { kind: 'choice', optionId: 'col:orders.created_at', remember: false } });
  assert.equal(state().live?.clarifications.length, 1, '同一条卡不能变成两条');
  assert.equal(state().live?.status, 'streaming');
});

test('卡片已经不在了（超时/中止）时，resolved 什么都不做，也不能把状态改坏', () => {
  useApp.setState({ live: { ...liveTurn(), status: 'done' } });
  state().handleAgentEvent({ type: 'clarification_resolved', id: 'ghost', answer: { kind: 'cancel' } });
  assert.equal(state().live?.status, 'done', '已收尾的回合不能被迟到事件改回运行中');
});

test('POST 失败（500）要提示、回滚答案并把卡片退回可点状态', async () => {
  state().handleAgentEvent(required('clar_1'));
  installed.routes.set('/api/agent/clarifications/clar_1', { status: 500, body: { error: { message: '桥接挂了', code: 'BOOM' } } });
  await state().resolveClarification('clar_1', { kind: 'choice', optionId: 'col:orders.paid_at', remember: false });
  assert.equal(state().toasts.length, 1, '没送达的口径必须说清楚');
  assert.equal(state().toasts[0].kind, 'error');
  // 不回滚的话，卡上会一直挂着「口径：支付时间」，而服务端根本没收到：
  // 之后每个数字都顶着这个没生效的口径，用户无从知道。
  assert.equal(state().live?.clarifications[0]?.answer, undefined, '没送达就不能显示成已选');
  assert.equal(state().live?.status, 'awaiting', '卡片还能点，状态得回到「等用户」');
});

test('答案已被服务端结算（404）时按已处理收摊：不回滚、不弹错', async () => {
  state().handleAgentEvent(required('clar_1'));
  installed.routes.set('/api/agent/clarifications/clar_1', { status: 404, body: { error: { message: 'not found', code: 'NOPE' } } });
  await state().resolveClarification('clar_1', { kind: 'choice', optionId: 'col:orders.paid_at', remember: false });
  assert.deepEqual(state().toasts, [], '404 是正常竞态，不该弹错误提示');
  assert.equal(state().live?.clarifications[0]?.answer?.kind, 'choice', '卡已经死了，回滚只会让人对着死卡反复点');
});

test('POST 在飞时另一端（手机）已答：迟到的失败不能抹掉别人的选择', async () => {
  state().handleAgentEvent(required('clar_1'));
  installed.routes.set('/api/agent/clarifications/clar_1', {
    status: 500,
    body: { error: { message: '桥接挂了', code: 'BOOM' } },
    hold: true,
  });
  const inflight = state().resolveClarification('clar_1', { kind: 'choice', optionId: 'col:orders.paid_at', remember: false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  state().handleAgentEvent({ type: 'clarification_resolved', id: 'clar_1', answer: { kind: 'free_text', text: '按退款后净额' } });

  installed.pending
    .get('/api/agent/clarifications/clar_1')
    ?.resolve(
      new Response(JSON.stringify({ error: { message: '桥接挂了', code: 'BOOM' } }), { status: 500, headers: { 'content-type': 'application/json' } }),
    );
  await inflight;
  assert.deepEqual(state().live?.clarifications[0]?.answer, { kind: 'free_text', text: '按退款后净额' }, '回滚只针对本次乐观写入');
});
