import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAgentEvent, caliberAnswerOf, isUnfinishedLiveTurn, liveTurnEndLabel, mobileTurnFromLive } from '../src/components/chat/turnModel';
import type { LiveTurn } from '../src/types';

const startLive = (): LiveTurn => ({
  sessionId: 's1',
  generation: 0,
  turnId: 't1',
  userText: '继续分析',
  text: '',
  thinking: '',
  tools: [],
  timeline: [],
  stream: '',
  streamThinking: '',
  plan: [],
  status: 'streaming',
  pendingApprovalIds: [],
  clarifications: [],
  suggestions: [],
  steps: 0,
  modelCalls: 0,
  contextTokens: 0,
  modelDurationMs: 0,
  tokensIn: 0,
  tokensOut: 0,
  startedAt: Date.now(),
  memories: [],
});

test('预算到期事件保留 deadline 原因并判为未完成', () => {
  const live = applyAgentEvent(startLive(), {
    type: 'aborted',
    turnId: 't1',
    reason: '回合已到达绝对时间预算',
    cause: 'deadline',
  });
  assert.equal(live.status, 'aborted');
  assert.equal(live.abortCause, 'deadline');
  assert.equal(live.abortReason, '回合已到达绝对时间预算');
  assert.equal(isUnfinishedLiveTurn(live), true);
  assert.equal(liveTurnEndLabel(live), '未完成');
});

test('用户主动停止不冒充预算到期，也不显示未完成', () => {
  const live = applyAgentEvent(startLive(), {
    type: 'aborted',
    turnId: 't1',
    reason: '用户中止',
    cause: 'user',
  });
  assert.equal(live.abortCause, 'user');
  assert.equal(isUnfinishedLiveTurn(live), false);
  assert.equal(liveTurnEndLabel(live), '已中止');
});

const askEvent = {
  type: 'clarification_required',
  id: 'c1',
  kind: 'time',
  key: 'time:orders',
  term: '销量',
  question: '「销量」按哪个时间算？',
  options: [
    { id: 'o1', label: '支付时间', detail: 'pay_time', sampleSql: 'GROUP BY pay_time' },
    { id: 'o2', label: '下单时间', detail: 'create_time' },
  ],
  allowFreeText: true,
};

test('澄清事件把卡片挂进时间线并把回合置成等用户', () => {
  const live = applyAgentEvent(applyAgentEvent(startLive(), { type: 'step_start', step: 1 }), askEvent);
  assert.equal(live.status, 'awaiting');
  assert.equal(live.clarifications.length, 1);
  assert.deepEqual(live.timeline.map((item) => item.kind), ['clarify']);
  const turn = mobileTurnFromLive(live);
  assert.equal(turn.stepped, true, '只有澄清卡的回合也要走时间线渲染');
  assert.equal(turn.entries[0]?.kind, 'clarify');
  assert.equal(turn.entries[0]?.clarificationAnswer, undefined);
});

test('同一个口径重复推送只留一张卡', () => {
  let live = applyAgentEvent(startLive(), askEvent);
  live = applyAgentEvent(live, askEvent);
  assert.equal(live.clarifications.length, 1);
  assert.equal(live.timeline.length, 1);
});

test('答案落回原卡：显示口径并恢复运行中', () => {
  let live = applyAgentEvent(startLive(), askEvent);
  live = applyAgentEvent(live, { type: 'clarification_resolved', id: 'c1', answer: { kind: 'choice', optionId: 'o1' } });
  assert.equal(live.status, 'streaming');
  assert.deepEqual(live.clarifications[0]?.answer, { kind: 'choice', optionId: 'o1' });
  const entry = mobileTurnFromLive(live).entries[0];
  assert.deepEqual(entry?.clarificationAnswer, { kind: 'choice', optionId: 'o1' });
  const { label, fromGlossary } = caliberAnswerOf(live.clarifications[0]!.clarification, entry?.clarificationAnswer);
  assert.equal(label, '支付时间');
  assert.equal(fromGlossary, false, '没勾记进词典就不能写「来自术语词典」');
});

test('回合被中止时未答的卡片留在对话流里，不凭空消失', () => {
  let live = applyAgentEvent(startLive(), askEvent);
  live = applyAgentEvent(live, { type: 'aborted', turnId: 't1', reason: '用户中止', cause: 'user' });
  const entries = mobileTurnFromLive(live).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.kind, 'clarify');
  assert.equal(entries[0]?.clarificationAnswer, undefined);
});
