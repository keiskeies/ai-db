import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { Clarification, ClarificationAnswer } from '@aidb/core';
import { createGateway } from '../src/server';
import { AgentHost, type AgentHostOptions } from '../src/agentHost';
import { ToolExecutor } from '../src/executor';
import { listenRandom } from './helpers';
import { hashToken } from '../src/crypto';

// docs/28 C2 的宿主侧：澄清答复通道（HTTP + WS）、口径落库与术语词典记忆。
// runtime 那一半（停在执行前、取消照常执行）在 packages/core/test/runtime.test.ts，
// 这里锁的是宿主：答复怎么变成「会话口径 + 词典记忆 + 审计 + 遥测」，以及越权/串代次必须失败。

const home = mkdtempSync(join(tmpdir(), 'aidb-clarify-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'clarify-secret',
  token: 'clarify-token',
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  attachmentDir: join(home, 'attachments'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});
const port = await listenRandom(gateway.server);
const base = `http://127.0.0.1:${port}`;
const wsUrl = `ws://127.0.0.1:${port}/ws?token=clarify-token`;
const executor = new ToolExecutor(gateway.store, gateway.manager, gateway.config, () => gateway.store.getSettings());

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

function makeHost(opts: Partial<AgentHostOptions> = {}): AgentHost {
  return new AgentHost({ store: gateway.store, manager: gateway.manager, executor, config: gateway.config, ...opts });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const api = (path: string, init: RequestInit = {}) => fetch(`${base}/api${path}`, {
  ...init,
  headers: { 'content-type': 'application/json', authorization: 'Bearer clarify-token', ...(init.headers ?? {}) },
});

const TIME_CLARIFICATION: Clarification = {
  id: 'clarify-time-1',
  kind: 'time',
  key: 'time:orders',
  term: '销量',
  question: '这里的「销量」按哪个时间统计？',
  options: [
    { id: 'col:orders.paid_at', label: '支付时间', detail: 'orders.paid_at：买家实际付款的时刻', sampleSql: 'SELECT COUNT(*) FROM orders', table: 'orders', column: 'paid_at' },
    { id: 'col:orders.created_at', label: '下单时间', detail: 'orders.created_at：订单创建的時刻', table: 'orders', column: 'created_at' },
  ],
  allowFreeText: true,
};

type OpenTurn = { id: string; sessionId: string; signal: AbortSignal; controller: AbortController; finish: () => void };

/** 开一个真回合（占住 active，代次语义与线上一致），测试自己负责 finish()。 */
function openTurn(host: AgentHost, sessionId: string): OpenTurn {
  const turn = (host as any).beginTurn(sessionId) as Omit<OpenTurn, 'sessionId'>;
  return { ...turn, sessionId };
}

/**
 * 挂一张待答卡：直接走宿主的 waitClarification，只省掉模型那一半。
 * 复制一份假的卡片结构就测不到「结算与中止抢跑」这类真问题——
 * 挂在卡片上的 onAbort 只做清理，中止/超时另有 giveUp 按取消结算并记遥测。
 */
function pendingCard(host: AgentHost, turn: OpenTurn, clarification = TIME_CLARIFICATION) {
  const answer = (host as any).waitClarification(clarification, turn.sessionId, turn) as Promise<ClarificationAnswer>;
  return { answer, id: clarification.id };
}

/** listTelemetry 是新→旧，所以「最近一条」在头部而不是尾部。 */
const clarifyEvents = () => gateway.store.listTelemetry(500).filter((event) => event.type === 'clarification');
const lastClarifyEvent = () => clarifyEvents()[0];

/**
 * 各用例用自己的术语，词典断言才不会读到上一条用例写的那一条
 * （同一次运行里所有会话共用一个 memories 表）。
 */
function clarifyFor(term: string, id = `clarify-${term}`): Clarification {
  return { ...TIME_CLARIFICATION, id, term, question: `这里的「${term}」按哪个时间统计？` };
}

test('选定口径：落会话口径 + 审计 + 遥测，且不带任何口径原文', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '口径选定' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  try {
    assert.equal(host.getClarificationOwner(card.id)?.turnId, turn.id);
    assert.equal(host.getClarificationOwner(card.id)?.sessionId, session.id);
    assert.equal(host.resolveClarification(card.id, { kind: 'choice', optionId: 'col:orders.paid_at', remember: false }), true);
    assert.deepEqual(await card.answer, { kind: 'choice', optionId: 'col:orders.paid_at', remember: false });
    assert.equal((host as any).clarifications.has(card.id), false, '答完必须消费掉，不能重复结算');

    const calibers = gateway.store.getSession(session.id)?.calibers ?? [];
    assert.equal(calibers.length, 1);
    assert.deepEqual(
      { key: calibers[0].key, term: calibers[0].term, label: calibers[0].label, table: calibers[0].table, column: calibers[0].column, kind: calibers[0].kind, source: calibers[0].source },
      { key: 'time:orders', term: '销量', label: '支付时间', table: 'orders', column: 'paid_at', kind: 'time', source: 'turn' },
    );

    // 没勾「记进术语词典」就不能凭空多一条词典记忆
    assert.equal(gateway.store.listMemories({ kind: 'glossary', q: '销量' }).length, 0, '没勾记住就不该写词典');

    const audit = gateway.store.listAudit({ limit: 20 }).find((entry) => entry.tool === 'clarify:time');
    assert.ok(audit, '澄清必须留审计');
    assert.equal(audit.approval, 'allow:session');
    assert.equal(audit.status, 'ok');
    assert.equal(audit.meta?.answerKind, 'choice');
    assert.equal(JSON.stringify(audit).includes('支付时间'), false, '审计只留术语名与列名，不留候选文案');

    const event = lastClarifyEvent();
    assert.deepEqual({ kind: event?.clarifyKind, outcome: event?.outcome, remembered: event?.remembered }, { kind: 'time', outcome: 'chosen', remembered: false });
    assert.equal(JSON.stringify(event).includes('支付时间'), false, '遥测不能带口径文案');
    assert.equal(JSON.stringify(event).includes('paid_at'), false, '遥测不能带列名');
  } finally {
    turn.finish();
  }
});

test('勾了「记进术语词典」：写 glossary 且来源真实，content 带物理列名', async () => {
  const host = makeHost();
  const connection = gateway.store.createConnection({ name: '口径词典', engine: 'sqlite', database: ':memory:' });
  const session = gateway.store.createSession({ title: '口径记词典', connectionId: connection.id, database: 'shop' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn, clarifyFor('客单价'));
  try {
    assert.equal(host.resolveClarification(card.id, { kind: 'choice', optionId: 'col:orders.paid_at', remember: true }), true);
    await card.answer;
    const [memory] = gateway.store.listMemories({ kind: 'glossary', q: '客单价' });
    assert.ok(memory, '勾了记住就要落词典');
    assert.equal(memory.title, '客单价');
    assert.equal(memory.scopeType, 'database');
    assert.match(memory.content, /orders\.paid_at/, '词典必须写出物理列，否则召回后没法写 SQL');
    assert.equal(memory.sourceSession, session.id, '来源会话确实知道，必须写');
    assert.equal(memory.sourceMessage, undefined, 'assistant 消息要到回合结束才落库，此刻不知道就不能编');
    const event = lastClarifyEvent();
    assert.equal(event?.remembered, true);
  } finally {
    turn.finish();
  }
});

test('取消口径：什么都不改，照常按模型原意继续', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '口径取消' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  try {
    assert.equal(host.resolveClarification(card.id, { kind: 'cancel' }), true);
    assert.deepEqual(await card.answer, { kind: 'cancel' });
    assert.equal((gateway.store.getSession(session.id)?.calibers ?? []).length, 0, '取消不写口径');
    assert.equal(gateway.store.listMemories({ kind: 'glossary', q: '销量' }).length, 0);
    const audit = gateway.store.listAudit({ limit: 20 }).find((entry) => entry.tool === 'clarify:time');
    assert.equal(audit?.approval, 'deny:once');
    assert.equal(lastClarifyEvent()?.outcome, 'cancelled', '取消也要留一条遥测，否则看不出澄清被拒了多少次');
  } finally {
    turn.finish();
  }
});

test('自由文本口径按原样落会话，但不猜列', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '口径自由输入' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn, clarifyFor('净销售额'));
  try {
    assert.equal(host.resolveClarification(card.id, { kind: 'free_text', text: '按退款后的净额算', remember: true }), true);
    await card.answer;
    const [note] = gateway.store.getSession(session.id)?.calibers ?? [];
    assert.equal(note.label, '按退款后的净额算');
    assert.equal(note.column, undefined, '人没指列就不能编一列出来');
    const [memory] = gateway.store.listMemories({ kind: 'glossary', q: '净销售额' });
    assert.ok(memory, '自由文本 + 记住同样进词典');
    assert.equal(lastClarifyEvent()?.outcome, 'free_text');
    assert.equal(JSON.stringify(clarifyEvents()).includes('按退款后的净额算'), false, '自由输入原文绝不进遥测');
  } finally {
    turn.finish();
  }
});

test('同一张卡不能答两次，未知 id 返回 404 语义', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '口径重复答复' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  try {
    assert.equal(host.resolveClarification('never-existed', { kind: 'cancel' }), false);
    assert.equal(host.resolveClarification(card.id, { kind: 'choice', optionId: 'col:orders.paid_at', remember: false }), true);
    assert.equal(host.resolveClarification(card.id, { kind: 'choice', optionId: 'col:orders.created_at', remember: false }), false, '第二次答复不能覆盖已定的口径');
    assert.deepEqual((gateway.store.getSession(session.id)?.calibers ?? [])[0]?.label, '支付时间');
    await card.answer;
  } finally {
    turn.finish();
  }
});

test('设备越权不能答口径，卡片留给有权限的一端', async () => {
  const host = makeHost();
  const allowed = gateway.store.createConnection({ name: 'clarify allowed', engine: 'sqlite', database: ':memory:' });
  const denied = gateway.store.createConnection({ name: 'clarify denied', engine: 'sqlite', database: ':memory:' });
  const device = gateway.store.createDevice({
    name: 'clarify acl', platform: 'ios', tokenHash: hashToken('clarify-device-token'), scope: 'device', connectionIds: [allowed.id],
  });
  const session = gateway.store.createSession({ title: '越权口径', connectionId: denied.id, permissionMode: 'readonly' });
  const access = { scope: 'device' as const, deviceId: device.id, connectionIds: [allowed.id] };
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  try {
    assert.equal(host.resolveClarification(card.id, { kind: 'choice', optionId: 'col:orders.paid_at', remember: true }, access), false);
    assert.equal((host as any).clarifications.has(card.id), true, '拒绝不能消费掉别人的卡');
    assert.equal((gateway.store.getSession(session.id)?.calibers ?? []).length, 0);
    turn.controller.abort();
    assert.deepEqual(await card.answer, { kind: 'cancel' }, '回合中止时未答的口径按取消结算，回合不能一直挂着');
    assert.equal((host as any).clarifications.has(card.id), false);
  } finally {
    turn.finish();
  }
});

test('回合中止把待答口径按取消结算，不会挂到 90 秒超时', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '中止时的口径' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  try {
    turn.controller.abort();
    assert.deepEqual(await card.answer, { kind: 'cancel' });
    assert.equal((host as any).clarifications.has(card.id), false, '中止后卡片要清掉，否则这张 id 还能被再答一次');
    assert.equal(lastClarifyEvent()?.outcome, 'cancelled', '超时/中止这条兜底路也要留痕');
  } finally {
    turn.finish();
  }
});

test('没人答口径：到点按取消放行，并记 timeout（否则「问了没人理」等于「没问过」）', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '口径超时' });
  // 不真等 90 秒：waitClarification 只读 signal/claim.deadlineAt，用一条快到点的预算把超时压到几十毫秒。
  const turn = { id: 'clarify-timeout-turn', signal: new AbortController().signal, claim: { deadlineAt: new Date(Date.now() + 30).toISOString() } };
  const answer = (host as any).waitClarification(clarifyFor('复购率'), session.id, turn) as Promise<ClarificationAnswer>;
  assert.deepEqual(await answer, { kind: 'cancel' }, '超时不能让回合一直挂着');
  assert.equal((host as any).clarifications.size, 0, '超时后卡片要清掉');
  assert.equal(lastClarifyEvent()?.outcome, 'timeout');
});

test('HTTP /agent/clarifications/:id：选项、自由文本截断、未知 id 404', async () => {
  const host = gateway.host;
  const session = gateway.store.createSession({ title: 'HTTP 口径答复' });
  const turn = openTurn(host, session.id);
  const card = pendingCard(host, turn);
  const freeCard = pendingCard(host, turn, { ...TIME_CLARIFICATION, id: 'clarify-time-2' });
  try {
    const missing = await api('/agent/clarifications/nope', { method: 'POST', body: JSON.stringify({ optionId: 'col:orders.paid_at' }) });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { ok: false });

    const ok = await api(`/agent/clarifications/${card.id}`, { method: 'POST', body: JSON.stringify({ optionId: 'col:orders.created_at', remember: true }) });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.deepEqual(await card.answer, { kind: 'choice', optionId: 'col:orders.created_at', remember: true });

    const long = await api(`/agent/clarifications/${freeCard.id}`, { method: 'POST', body: JSON.stringify({ text: `  ${'口'.repeat(260)}  ` }) });
    assert.equal(long.status, 200);
    const answered = await freeCard.answer;
    assert.equal(answered.kind, 'free_text');
    assert.equal(answered.kind === 'free_text' ? answered.text.length : 0, 200, '自由文本要截断，且去掉首尾空白');

    const cancelled = await api(`/agent/clarifications/${freeCard.id}`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(cancelled.status, 404, '已结算的卡再答一次就是 404');
  } finally {
    turn.finish();
  }
});

async function connect(): Promise<WebSocket> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return ws;
}

function nextMessage(ws: WebSocket, type: string, timeoutMs = 1500): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`未收到 ${type}`));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      const event = JSON.parse(String(raw));
      if (event.type !== type) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(event);
    };
    ws.on('message', onMessage);
  });
}

test('WS clarification 必须属于本连接登记的当前代次', async (t) => {
  const host = gateway.host;
  const session = gateway.store.createSession({ title: 'WS 口径答复' });
  const gate = deferred();
  const started = deferred();
  let currentTurnId: string | undefined;
  t.mock.method(host, 'startTurn', (async () => {
    currentTurnId = 'ws-clarify-turn';
    started.resolve();
    await gate.promise;
  }) as AgentHost['startTurn']);
  t.mock.method(host, 'getTurnId', () => currentTurnId);

  const timer = setTimeout(() => undefined, 60_000);
  timer.unref();
  const answer = deferred<ClarificationAnswer>();
  (host as any).clarifications.set('ws-clarify-1', {
    resolve: (value: ClarificationAnswer) => answer.resolve(value),
    timer,
    sessionId: session.id,
    turnId: 'ws-clarify-turn',
    clarification: TIME_CLARIFICATION,
    startedAt: Date.now(),
    onAbort: () => clearTimeout(timer),
  });
  const ws = await connect();
  try {
    ws.send(JSON.stringify({ type: 'turn', sessionId: session.id, text: '建立口径所属代次' }));
    await started.promise;

    ws.send(JSON.stringify({ type: 'clarification', clarificationId: 'forged-clarify', optionId: 'col:orders.paid_at' }));
    assert.equal((await nextMessage(ws, 'clarification_ack')).ok, false, '知道 id 也不能答不存在的卡');

    ws.send(JSON.stringify({ type: 'clarification', clarificationId: 'ws-clarify-1', optionId: 'col:orders.paid_at', remember: true }));
    const ack = await nextMessage(ws, 'clarification_ack');
    assert.equal(ack.ok, true);
    assert.equal(typeof ack.correlationId, 'string');
    assert.deepEqual(await answer.promise, { kind: 'choice', optionId: 'col:orders.paid_at', remember: true });
  } finally {
    clearTimeout(timer);
    (host as any).clarifications.delete('ws-clarify-1');
    gate.resolve();
    if (ws.readyState !== WebSocket.CLOSED) await new Promise<void>((resolve) => { ws.once('close', () => resolve()); ws.close(); });
  }
});
