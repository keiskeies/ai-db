import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentRuntime } from '../src/agent/runtime';
import { HANDOFF_NOTE_PREFIX } from '../src/agent/handoff';
import { estimateMessagesTokens } from '../src/agent/tokens';
import type { AgentEvent, AgentRuntimeDeps, LlmProvider, ProviderEvent, ProviderMessage, ProviderRequest, ToolCall } from '../src/agent/types';

/**
 * 交接摘要第二层在 runtime 侧的接线回归（docs/32 §C3-2、不变量 6）。
 *
 * core 只管两件事：机械说明插在哪、润色版换进去之前先过成本复核。摘要本身在宿主，
 * 所以这里用假的 handoffNote 把三条路径钉死：成功替换、失败/为空保持机械版逐字节一致、
 * 比机械版更贵的润色版整条不换。「压缩成功、说明却把窗口顶回预算线外」这种错误
 * 只有成本复核能挡，肉眼在真实会话里看不出来。
 */

class RecordingProvider implements LlmProvider {
  id = 'recording';
  label = 'Recording';
  requests: ProviderRequest[] = [];
  async *stream(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
    this.requests.push({ ...request, messages: request.messages.map((m) => ({ ...m })) });
    yield { type: 'text', text: '好' };
    yield { type: 'done', stopReason: 'end_turn' };
  }
}

const big = (n: number): string => 'x'.repeat(n);

function roundTrip(prefix: string, calls: ToolCall[], payloadChars = 2000): ProviderMessage[] {
  const messages: ProviderMessage[] = [{ role: 'assistant', content: `${prefix} 这一步我做完了`, toolCalls: calls }];
  for (const call of calls) {
    messages.push({
      role: 'tool',
      toolCallId: call.id,
      name: call.name,
      content: JSON.stringify({ ok: true, summary: `${prefix} 查到 42 行`, data: { columns: ['a', 'b'], rows: [[`${prefix}-1`, big(payloadChars)]] } }, null, 2),
    });
  }
  return messages;
}

const call = (id: string, name = 'run_sql', args: Record<string, unknown> = { sql: `select ${id} from orders` }): ToolCall => ({ id, name, args });

/** 与 compaction.test 同一条长会话；28% 预算档会产出交接说明（机械层回归里已标定）。 */
function longSession(): ProviderMessage[] {
  const out: ProviderMessage[] = [{ role: 'user', content: '按支付时间算 3 月的含税 GMV，并和 2 月比一比' }];
  out.push(...roundTrip('第1步', [call('c1')]));
  out.push(...roundTrip('第2步', [call('c2')]));
  out.push(...roundTrip('计划', [call('p1', 'update_plan', { items: ['定口径', '查 3 月', '对比 2 月'] })], 200));
  out.push(...roundTrip('写备注', [call('w1', 'run_sql', { sql: 'update orders set note = 1 where id = 7' })], 300));
  out.push(...roundTrip('第5步', [call('c5')]));
  out.push(...roundTrip('记忆', [call('m1', 'memory_write', { key: 'caliber', value: '含税 GMV' })], 200));
  out.push({ role: 'user', content: '再按渠道拆一下' });
  return out;
}

const baseInput = {
  sessionId: 's1',
  userText: '当前提问',
  mode: 'ask' as const,
  environment: 'dev' as const,
  connectionReadonly: false,
  context: {},
};

/**
 * 跑一个「开局即超载」的回合：历史本身就越过触发线，第一次模型请求之前就要压缩。
 * 返回第一次请求实际带出去的消息（润色版是否顶上，就看这一份）与压缩事件。
 */
async function runTurn(handoffNote: AgentRuntimeDeps['handoffNote']) {
  const history = longSession();
  const full = estimateMessagesTokens(history);
  const provider = new RecordingProvider();
  const events: AgentEvent[] = [];
  const runtime = new AgentRuntime({
    provider,
    buildSystem: () => 'system',
    // 不下发工具目录：提示词占用只剩 system 那一行，预算换算没有第三方变量。
    tools: [],
    executeTool: async () => ({ ok: true, summary: 'ok', meta: { durationMs: 1 } }),
    requestApproval: async () => ({ decision: 'allow' as const, scope: 'once' as const }),
    emit: (event) => events.push(event),
    generateId: () => 'id_1',
    now: () => 0,
    // 触发线贴着历史大小，必动手；目标线取历史的 30%——这一档机械层会插交接说明（下面第一条断言钉住）。
    contextTokenBudget: full - 1,
    contextTokenTarget: Math.floor(full * 0.30),
    ...(handoffNote ? { handoffNote } : {}),
  });
  await runtime.run({ ...baseInput, history });
  const first = provider.requests[0];
  const notes = (first?.messages ?? []).filter((m) => m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(HANDOFF_NOTE_PREFIX));
  const compacted = events.filter((e) => e.type === 'compacted');
  return { messages: first.messages, notes, compacted };
}

test('C3-2：润色版在下一次请求之前顶替机械说明，且窗口里只有一条', async () => {
  const seen: { budgetTokens: number; folded: number }[] = [];
  const turn = await runTurn(async (info) => {
    seen.push({ budgetTokens: info.budgetTokens, folded: info.folded.length });
    return `${HANDOFF_NOTE_PREFIX} 润色版：前面查过 GMV 与渠道拆分，口径按支付时间。`;
  });
  assert.equal(turn.compacted.length, 1);
  assert.equal((turn.compacted[0] as { layer?: string }).layer, 'mid');
  assert.equal(turn.notes.length, 1, '说明只有一条：替换而非追加');
  assert.ok(turn.notes[0].content.startsWith(HANDOFF_NOTE_PREFIX), '前缀由代码控制：换了正文也不能动，否则整段提示词缓存作废');
  assert.ok(turn.notes[0].content.includes('润色版'), '下一次请求带的应是润色版正文');
  assert.ok(!turn.notes[0].content.includes('CALIBER'), '机械正文不应与润色版并存');
  assert.equal(seen.length, 1);
  assert.ok(seen[0].budgetTokens > 0, '宿主拿到的额度就是那条说明的额度');
  assert.ok(seen[0].folded > 0, '给摘要的素材是被折叠的原文');
});

test('不变量 6：摘要抛错 / 返回空 / 没接线，三种情况的请求与纯机械版逐字节一致', async () => {
  const mechanical = await runTurn(undefined);
  assert.equal(mechanical.notes.length, 1, '夹具得先真的产出机械说明');
  for (const [label, note] of [
    ['抛错', async () => { throw new Error('provider down'); }],
    ['返回 undefined', async () => undefined],
    ['返回空串', async () => ''],
  ] as const) {
    const turn = await runTurn(note);
    assert.deepEqual(turn.messages, mechanical.messages, `${label}：窗口必须与第一层机械结果逐字节一致`);
    assert.equal(turn.compacted.length, mechanical.compacted.length, `${label}：摘要失败不影响压缩本身的账`);
  }
});

test('C3-2 成本复核：比机械说明更贵的润色版整条不换', async () => {
  const mechanical = await runTurn(undefined);
  const turn = await runTurn(async () => `${HANDOFF_NOTE_PREFIX} ${'z'.repeat(30000)}`);
  assert.deepEqual(turn.messages, mechanical.messages, '更贵的润色版会把窗口顶回预算线外，必须原样保留机械版');
  assert.equal(turn.notes[0].content, mechanical.notes[0].content);
});
