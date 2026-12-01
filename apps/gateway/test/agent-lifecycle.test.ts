import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRuntime } from '@aidb/core';
import { createGateway } from '../src/server';
import { AgentHost, auditInjectionHit, compactProviderHistory, providerHistory } from '../src/agentHost';
import { ToolExecutor } from '../src/executor';
import { listenRandom } from './helpers';

const home = mkdtempSync(join(tmpdir(), 'aidb-agent-lifecycle-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'lifecycle-secret',
  token: 'lifecycle-token',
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
const executor = new ToolExecutor(gateway.store, gateway.manager, gateway.config, () => gateway.store.getSettings());

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

function makeHost(): AgentHost {
  return new AgentHost({ store: gateway.store, manager: gateway.manager, executor, config: gateway.config });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const api = (path: string, init: RequestInit = {}) => fetch(`${base}/api${path}`, {
  ...init,
  headers: { 'content-type': 'application/json', authorization: 'Bearer lifecycle-token', ...(init.headers ?? {}) },
});

test('active 在第一次 await 前注册，预检失败也会释放回合', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '并发占用' });
  const imageGate = deferred<never[]>();
  const originalLoadImages = (host as any).loadImages;
  (host as any).loadImages = () => imageGate.promise;
  try {
    const first = host.startTurn(session.id, { text: '第一回合' }, () => undefined);
    assert.equal(host.isRunning(session.id), true, '图片加载让出执行权时也必须已占用 active');
    await assert.rejects(
      host.startTurn(session.id, { text: '并发第二回合' }, () => undefined),
      (error: any) => error?.code === 'SESSION_BUSY',
    );
    imageGate.resolve([]);
    await first;
    assert.equal(host.isRunning(session.id), false);

    (host as any).loadImages = async () => { throw Object.assign(new Error('图片不存在'), { code: 'ATTACHMENT_NOT_FOUND' }); };
    await assert.rejects(
      host.startTurn(session.id, { text: '预检失败' }, () => undefined),
      (error: any) => error?.code === 'ATTACHMENT_NOT_FOUND',
    );
    assert.equal(host.isRunning(session.id), false, 'runtime 启动前的异常不能泄漏 active');

    (host as any).loadImages = async () => [];
    await host.startTurn(session.id, { text: '失败后仍可重试' }, () => undefined);
    assert.equal(host.isRunning(session.id), false);
  } finally {
    (host as any).loadImages = originalLoadImages;
  }
});

test('旧回合 finally 与带代次的 abort 不会清掉或中止新回合', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '代次隔离' });
  const imageGate = deferred<never[]>();
  const originalLoadImages = (host as any).loadImages;
  (host as any).loadImages = () => imageGate.promise;
  try {
    const oldTurn = host.startTurn(session.id, { text: '旧回合' }, () => undefined);
    const oldTurnId = host.getTurnId(session.id);
    assert.ok(oldTurnId);

    // 模拟旧回合收尾期间已经换成新代次，直接锁住 finally 的对象身份校验。
    const replacement = (host as any).beginTurn(session.id) as { id: string; controller: AbortController; finish: () => void };
    imageGate.resolve([]);
    await oldTurn;

    assert.equal(host.getTurnId(session.id), replacement.id, '旧 finally 不能删除新 active');
    assert.equal(host.abort(session.id, 'user', oldTurnId), false, '旧 WS 的代次不能中止新回合');
    assert.equal(replacement.controller.signal.aborted, false);
    assert.equal(host.abort(session.id, 'user', replacement.id), true);
    assert.equal(replacement.controller.signal.aborted, true);
    replacement.finish();
    assert.equal(host.isRunning(session.id), false);
  } finally {
    (host as any).loadImages = originalLoadImages;
  }
});

test('AgentHost 重新加载设备状态与 ACL，撤销、到期或降级后拒绝 turn/abort/approval', async () => {
  const host = makeHost();
  const allowed = gateway.store.createConnection({ name: 'Host ACL allowed', engine: 'sqlite', database: ':memory:' });
  for (const state of ['revoked', 'expired', 'downgraded'] as const) {
    const token = `host-acl-${state}`;
    const device = gateway.store.createDevice({
      name: state, platform: 'ios', tokenHash: `hash-${state}`, scope: 'device', connectionIds: [allowed.id],
    });
    const session = gateway.store.createSession({ title: state, connectionId: allowed.id, permissionMode: 'readonly' });
    const access = { scope: 'device' as const, deviceId: device.id, connectionIds: [allowed.id] };

    const before = (host as any).beginTurn(session.id) as { id: string; controller: AbortController; finish: () => void };
    assert.equal(host.abort(session.id, 'user', before.id, access), true, `${state}: 初始 ACL 应允许`);
    before.finish();

    if (state === 'revoked') gateway.store.revokeDevice(device.id);
    if (state === 'expired') gateway.store.db.prepare("UPDATE devices SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(device.id);
    if (state === 'downgraded') gateway.store.db.prepare("UPDATE devices SET scope = 'mcp:readonly' WHERE id = ?").run(device.id);

    await assert.rejects(
      host.startTurn(session.id, { text: '失效设备回合', mode: 'readonly' }, () => undefined, access),
      (error: any) => error?.code === 'CONNECTION_FORBIDDEN' && error?.status === 403,
      state,
    );
    const turn = (host as any).beginTurn(session.id) as { id: string; controller: AbortController; finish: () => void };
    try {
      assert.equal(host.abort(session.id, 'user', turn.id, access), false, state);
      assert.equal(turn.controller.signal.aborted, false, state);
      const payload = {
        id: `approval-${state}`,
        call: { id: `call-${state}`, name: 'run_sql', args: { sql: 'SELECT 1', connectionId: allowed.id } },
        risk: 'read' as const,
        summary: state,
        sql: 'SELECT 1',
        expiresAt: Date.now() + 60_000,
      };
      const decision = (host as any).waitApproval(payload, session.id, turn) as Promise<any>;
      assert.equal(host.resolveApproval(payload.id, 'allow', 'once', undefined, access), false, state);
      assert.equal((host as any).approvals.has(payload.id), true, state);
      turn.controller.abort();
      assert.deepEqual(await decision, { decision: 'deny', scope: 'once' });
    } finally {
      turn.finish();
    }
  }
});

test('device approval rechecks the persisted ACL of the tool target, not only its session', async () => {
  const host = makeHost();
  const allowed = gateway.store.createConnection({ name: 'approval session', engine: 'sqlite', database: ':memory:' });
  const denied = gateway.store.createConnection({ name: 'approval target', engine: 'sqlite', database: ':memory:' });
  const device = gateway.store.createDevice({
    name: 'approval ACL', platform: 'ios', tokenHash: 'hash-approval-target', scope: 'device', connectionIds: [allowed.id],
  });
  const session = gateway.store.createSession({ title: 'approval target ACL', connectionId: allowed.id, permissionMode: 'ask' });
  const access = { scope: 'device' as const, deviceId: device.id, connectionIds: [allowed.id] };
  const turn = (host as any).beginTurn(session.id) as { controller: AbortController; finish: () => void };
  try {
    const payload = {
      id: 'approval-cross-target',
      call: { id: 'call-cross-target', name: 'run_sql', args: { sql: 'DELETE FROM items', connectionId: denied.id } },
      risk: 'destructive' as const,
      summary: '跨连接审批',
      sql: 'DELETE FROM items',
      expiresAt: Date.now() + 60_000,
    };
    const decision = (host as any).waitApproval(payload, session.id, turn) as Promise<any>;
    assert.equal(host.resolveApproval(payload.id, 'allow', 'once', undefined, access), false);
    assert.equal((host as any).approvals.has(payload.id), true);
    turn.controller.abort();
    assert.deepEqual(await decision, { decision: 'deny', scope: 'once' });
  } finally {
    turn.finish();
  }
});

test('resolveApproval 透传 planId，运行时按计划结算', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: 'plan 透传', connectionId: undefined, permissionMode: 'ask' });
  const turn = (host as any).beginTurn(session.id) as { id: string; controller: AbortController; finish: () => void };
  try {
    const payload = {
      id: 'approval-plan',
      call: { id: 'call-plan', name: 'run_sql', args: { sql: 'CREATE TABLE t (id INT)', connectionId: undefined } },
      risk: 'ddl' as const,
      summary: '建表',
      sql: 'CREATE TABLE t (id INT)',
      expiresAt: Date.now() + 60_000,
    };
    const decision = (host as any).waitApproval(payload, session.id, turn) as Promise<{ decision: string; scope: string; planId?: string }>;
    assert.equal(host.resolveApproval(payload.id, 'allow', 'once', 'plan:xyz'), true);
    const resolved = await decision;
    assert.deepEqual(resolved, { decision: 'allow', scope: 'once', planId: 'plan:xyz' });
  } finally {
    turn.finish();
  }
});

test('waitApproval 到期无人确认：自动拒绝并带 timedOut=true（C8 验 3）', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '超时审批', connectionId: undefined, permissionMode: 'ask' });
  // beginTurn 的 deadline 定时器只在 claim.status === 'running' 时真正 abort；
  // 这里用 status='done' 让 deadlineTimer 提前返回（不 abort turn.signal），
  // 而 waitApproval 的 remaining=max(0, 已过去的 deadline - now)=0 → 下一轮宏任务触发
  // settle(true)，无人确认即自动拒绝并标记 timedOut —— 与用户在 5 分钟内没点按钮等价。
  const claim = {
    id: 'claim-timeout', ownerId: 'owner-test', status: 'done' as const,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    deadlineAt: new Date(Date.now() - 1).toISOString(),
  };
  const turn = (host as any).beginTurn(session.id, claim) as { id: string; controller: AbortController; finish: () => void };
  try {
    const payload = {
      id: 'approval-timeout',
      call: { id: 'call-timeout', name: 'run_sql', args: { sql: 'SELECT 1', connectionId: undefined } },
      risk: 'read' as const,
      summary: '超时审批',
      sql: 'SELECT 1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const decision = (host as any).waitApproval(payload, session.id, turn) as Promise<any>;
    // 什么都不点，等 0ms 定时器触发
    const resolved = await decision;
    assert.deepEqual(resolved, { decision: 'deny', scope: 'once', timedOut: true }, '到期必须自动拒绝且标记 timedOut');
    assert.equal((host as any).approvals.has(payload.id), false, '结算后槽位要清掉');
  } finally {
    turn.finish();
  }
});

test('SSE 迟到 close 只取消本请求捕获的代次，不中止同会话替代回合', async (t) => {
  const host = gateway.host;
  const session = gateway.store.createSession({ title: 'SSE 迟到关闭' });
  const oldGate = deferred<void>();
  const newGate = deferred<void>();
  const oldStarted = deferred<void>();
  const newStarted = deferred<void>();
  const closeCaptured = deferred<void>();
  const aborts: Array<{ sessionId: string; turnId?: string }> = [];
  let currentTurnId: string | undefined;
  let starts = 0;
  let releaseClose: (() => void) | undefined;
  t.mock.method(host, 'startTurn', (async () => {
    starts += 1;
    currentTurnId = starts === 1 ? 'sse-old-turn' : 'sse-new-turn';
    if (starts === 1) {
      oldStarted.resolve();
      await oldGate.promise;
    } else {
      newStarted.resolve();
      await newGate.promise;
    }
  }) as AgentHost['startTurn']);
  t.mock.method(host, 'getTurnId', () => currentTurnId);
  t.mock.method(host, 'abort', ((sessionId: string, _cause: 'user' | 'disconnected', turnId?: string) => {
    aborts.push({ sessionId, turnId });
    return true;
  }) as AgentHost['abort']);

  // 截住第一个 SSE 响应的 close 事件，模拟它在替代回合启动后才迟到。
  const onRequest = (req: any, res: any) => {
    if (!String(req.url).includes('/turns') || releaseClose) return;
    const emit = res.emit.bind(res);
    res.emit = (event: string, ...args: any[]) => {
      if (event !== 'close') return emit(event, ...args);
      releaseClose = () => emit('close', ...args);
      closeCaptured.resolve();
      return true;
    };
  };
  gateway.server.on('request', onRequest);
  const oldController = new AbortController();
  const newController = new AbortController();
  try {
    const oldResponse = api(`/agent/sessions/${session.id}/turns`, {
      method: 'POST', body: JSON.stringify({ text: '旧回合' }), signal: oldController.signal,
    }).catch(() => undefined);
    await oldStarted.promise;
    oldController.abort();
    await closeCaptured.promise;

    const newResponse = api(`/agent/sessions/${session.id}/turns`, {
      method: 'POST', body: JSON.stringify({ text: '替代回合' }), signal: newController.signal,
    });
    await newStarted.promise;
    releaseClose?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(aborts, [{ sessionId: session.id, turnId: 'sse-old-turn' }]);
    assert.equal(currentTurnId, 'sse-new-turn');

    newGate.resolve();
    await newResponse;
  } finally {
    releaseClose?.();
    oldGate.resolve();
    newGate.resolve();
    oldController.abort();
    newController.abort();
    gateway.server.off('request', onRequest);
  }
});

test('历史重建保留 tool_call 参数与配对的 tool_result，并丢弃未完成调用', async () => {
  const session = gateway.store.createSession({ title: '工具历史' });
  gateway.store.appendMessage({ sessionId: session.id, role: 'user', content: '统计订单' });
  const result = { ok: true, summary: '两行', data: { rows: [['paid', 2]] }, meta: { durationMs: 3 } };
  gateway.store.appendMessage({
    sessionId: session.id,
    role: 'assistant',
    content: '查询结果如下',
    blocks: [
      { type: 'tool_call', callId: 'call-1', tool: 'run_sql', args: { sql: 'SELECT status, COUNT(*) FROM orders GROUP BY status' }, risk: 'read' },
      { type: 'tool_result', callId: 'call-1', tool: 'run_sql', result, status: 'ok' },
      { type: 'tool_call', callId: 'unfinished', tool: 'run_sql', args: { sql: 'SELECT 1' }, risk: 'read' },
      { type: 'tool_result', callId: 'orphan', tool: 'run_sql', result, status: 'ok' },
    ],
  });

  const history = await providerHistory(gateway.store.listMessages(session.id), gateway.config.attachmentDir);
  assert.deepEqual(history.map((message) => message.role), ['user', 'assistant', 'tool']);
  const assistant = history[1];
  assert.equal(assistant.role, 'assistant');
  if (assistant.role !== 'assistant') assert.fail('assistant 历史丢失');
  assert.equal(assistant.toolCalls?.length, 1);
  assert.deepEqual(assistant.toolCalls?.[0].args, { sql: 'SELECT status, COUNT(*) FROM orders GROUP BY status' });
  const tool = history[2];
  assert.equal(tool.role, 'tool');
  if (tool.role !== 'tool') assert.fail('tool 历史丢失');
  assert.equal(tool.toolCallId, 'call-1');
  assert.equal(tool.name, 'run_sql');
  assert.deepEqual(JSON.parse(tool.content), result);
});

test('历史预算裁剪不会留下孤立 tool 消息或不完整的 tool_calls', () => {
  const messages: Parameters<typeof compactProviderHistory>[0] = [
    { role: 'user', content: '很早的问题' },
    { role: 'assistant', content: '先查两张表', toolCalls: [
      { id: 'call-a', name: 'run_sql', args: { sql: 'SELECT 1' } },
      { id: 'call-b', name: 'run_sql', args: { sql: 'SELECT 2' } },
    ] },
    { role: 'tool', toolCallId: 'call-a', name: 'run_sql', content: '1' },
    { role: 'tool', toolCallId: 'call-b', name: 'run_sql', content: '2' },
    { role: 'user', content: '最新问题' },
  ];
  assert.deepEqual(compactProviderHistory(messages, Number.MAX_SAFE_INTEGER), messages);
  // 一轮往返是原子单位：预算装不下整组就整组走，绝不留「有 tool_calls 没结果」或
  // 「有结果没宿主」的半截结构——那会被服务商直接 400。首尾提问属于不变量，必然存活。
  // 预算狠到什么都装不下时（极端档）留的是四类锚点，其中包含**最近一组往返**：
  // 那是回答当前提问最新的一手数据，第二层本来也用 `groups.slice(0, -1)` 保着它。
  assert.deepEqual(compactProviderHistory(messages, 1), messages);
  // 只有一段往返时无从下手：唯一的候选既是「最近一组」又是硬保留以外的全部，
  // 压它等于把这一回合刚查到的数全扔了 —— 宁可不压，也不能发一份没有数据的请求。
  assert.deepEqual(compactProviderHistory(messages, 40), messages);
  // 只剩一段宿主与半截结果、连一个 user 锚点都没有时：退回纯正文，不发半截 tool_calls。
  assert.deepEqual(compactProviderHistory(messages.slice(1, 3), 1), [
    { role: 'assistant', content: '先查两张表' },
  ]);
});

test('审批审计失败时保留 pending，可重试且 Promise 最终结算', async () => {
  const host = makeHost();
  const session = gateway.store.createSession({ title: '审批审计' });
  const payload = {
    id: 'approval-audit',
    call: { id: 'call-1', name: 'run_sql', args: { sql: 'DELETE FROM orders' } },
    risk: 'destructive' as const,
    summary: '删除订单',
    sql: 'DELETE FROM orders',
    expiresAt: Date.now() + 60_000,
  };
  const turn = (host as any).beginTurn(session.id) as { finish: () => void };
  const decision = (host as any).waitApproval(payload, session.id, turn) as Promise<any>;
  const originalAudit = gateway.store.addAudit.bind(gateway.store);
  let fail = true;
  gateway.store.addAudit = ((entry: any) => {
    if (fail) throw new Error('审计存储不可用');
    originalAudit(entry);
  }) as typeof gateway.store.addAudit;
  try {
    assert.throws(() => host.resolveApproval(payload.id, 'deny', 'once'), /审计存储不可用/);
    assert.equal((host as any).approvals.has(payload.id), true, '审计失败不能先消费审批');
    fail = false;
    assert.equal(host.resolveApproval(payload.id, 'deny', 'once'), true);
    assert.deepEqual(await decision, { decision: 'deny', scope: 'once' });
    assert.equal((host as any).approvals.has(payload.id), false);
  } finally {
    const pending = (host as any).approvals.get(payload.id);
    if (pending) {
      clearTimeout(pending.timer);
      (host as any).approvals.delete(payload.id);
      pending.resolve({ decision: 'deny', scope: 'once' });
    }
    gateway.store.addAudit = originalAudit;
    turn.finish();
  }
});

test('/init 中止后不会遗留失效标记，下一回合仍可启动', async () => {
  const host = makeHost();
  const connection = gateway.store.listConnections()[0];
  assert.ok(connection);
  const session = gateway.store.createSession({ title: '初始化中止', connectionId: connection.id });
  const schemaGate = deferred<any[]>();
  const schemaStarted = deferred<void>();
  const originalSchema = gateway.manager.schema.bind(gateway.manager);
  gateway.manager.schema = (async () => {
    schemaStarted.resolve();
    return schemaGate.promise;
  }) as typeof gateway.manager.schema;
  try {
    const turn = host.startTurn(session.id, { text: '/init' }, () => undefined);
    await schemaStarted.promise;
    assert.equal(host.abort(session.id, 'user'), true);
    schemaGate.reject(new Error('schema 已取消'));
    await turn;

    assert.equal(host.isRunning(session.id), false);
    assert.equal(gateway.store.getSession(session.id)?.status, 'aborted');
    assert.equal(gateway.store.listMessages(session.id).some((message) => message.role === 'assistant'), false);
    await host.startTurn(session.id, { text: '初始化后继续对话' }, () => undefined);
    assert.equal(host.isRunning(session.id), false);
  } finally {
    gateway.manager.schema = originalSchema;
  }
});

test('普通回合与 /init 的 schema 读取都受绝对deadline取消', async () => {
  const connection = gateway.store.listConnections()[0];
  assert.ok(connection);
  const host = new AgentHost({
    store: gateway.store,
    manager: gateway.manager,
    executor,
    config: { ...gateway.config, agentTurnMs: 500 },
  });
  const originalSchema = gateway.manager.schema.bind(gateway.manager);
  let schemaStarted!: () => void;
  let options: any;
  gateway.manager.schema = (async (_id: string, _db: string, _refresh: boolean, _ttl: number, opts: any) => {
    options = opts;
    schemaStarted();
    return new Promise<any[]>((_, reject) => {
      const abort = () => reject(Object.assign(new Error('schema aborted'), { code: 'ABORTED' }));
      if (opts.signal.aborted) abort();
      else opts.signal.addEventListener('abort', abort, { once: true });
    });
  }) as typeof gateway.manager.schema;
  try {
    for (const text of ['普通回合结构读取', '/init']) {
      const started = new Promise<void>((resolve) => { schemaStarted = resolve; });
      options = undefined;
      const session = gateway.store.createSession({ title: `deadline ${text}`, connectionId: connection.id });
      const emitted: any[] = [];
      const pending = host.startTurn(session.id, { text }, (event) => emitted.push(event));
      await started;
      const turnId = host.getTurnId(session.id);
      assert.ok(turnId);
      assert.ok(gateway.store.getTurn(turnId)?.deadlineAt, '持久化 claim 必须保留绝对deadline');
      assert.equal(options.signal.aborted, false);
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 500, 'schema 必须拿到回合剩余预算');
      assert.equal(options.executionId, turnId);
      if (text === '/init') {
        await pending;
        assert.ok(emitted.some((event) => event.type === 'error' && event.code === 'TURN_DEADLINE'));
      } else {
        await assert.rejects(pending, (error: any) => error?.code === 'TURN_DEADLINE');
      }
      assert.equal(options.signal.aborted, true);
      assert.equal(host.isRunning(session.id), false);
    }
  } finally {
    gateway.manager.schema = originalSchema;
  }
});

test('AIDB_AGENT_TURN_MS=0 的显式关闭不会给 schema 注入超时', async () => {
  const session = gateway.store.createSession({ title: 'deadline opt-out' });
  let options: any;
  const manager = {
    schema: async (_id: string, _db: string, _refresh: boolean, _ttl: number, opts: any) => {
      options = opts;
      return [];
    },
  } as any;
  const host = new AgentHost({ store: gateway.store, manager, executor, config: { ...gateway.config, agentTurnMs: 0 } });
  const turn = (host as any).beginTurn(session.id) as { signal: AbortSignal; finish: () => void };
  try {
    await (host as any).schemaForTurn(turn, 'connection');
    assert.equal(options.signal, turn.signal);
    assert.equal(options.timeoutMs, undefined);
    assert.equal('timeoutMs' in options, false);
  } finally {
    turn.finish();
  }
});

test('DELETE 运行中的会话先取消并等待旧回合，且期间拒绝新回合', async () => {
  const host = gateway.host;
  const session = gateway.store.createSession({ title: '删除运行回合' });
  const runtimeGate = deferred<void>();
  const runtimeStarted = deferred<void>();
  const originalRun = AgentRuntime.prototype.run;
  AgentRuntime.prototype.run = async function () {
    runtimeStarted.resolve();
    await runtimeGate.promise;
    return {
      text: '旧回合迟到结果',
      status: 'done' as const,
      usage: { tokensIn: 0, tokensOut: 0 },
      steps: 1,
      modelCalls: 1,
      contextTokens: 0,
      modelDurationMs: 0,
      toolCalls: 0,
      plan: [],
      stop: 'end_turn' as const,
    };
  };
  const originalAbort = host.abort.bind(host);
  const abortSeen = deferred<void>();
  host.abort = ((...args: Parameters<AgentHost['abort']>) => {
    const result = originalAbort(...args);
    abortSeen.resolve();
    return result;
  }) as AgentHost['abort'];
  try {
    const turnResponse = api(`/agent/sessions/${session.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({ text: '删除我' }),
    });
    assert.equal((await turnResponse).status, 200);
    await runtimeStarted.promise;

    let deleted = false;
    const deleteResponse = api(`/agent/sessions/${session.id}`, { method: 'DELETE' }).then((response) => {
      deleted = true;
      return response;
    });
    await abortSeen.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(deleted, false, '旧 runtime 未收尾时 DELETE 不能提前返回');
    assert.ok(gateway.store.getSession(session.id));
    await assert.rejects(
      host.startTurn(session.id, { text: '删除期间的新回合' }, () => undefined),
      (error: any) => error?.code === 'SESSION_BUSY',
    );

    runtimeGate.resolve();
    const response = await deleteResponse;
    assert.equal(response.status, 204);
    assert.equal(gateway.store.getSession(session.id), undefined);
    assert.deepEqual(gateway.store.listMessages(session.id), [], '旧回合不能在删除后重新写回消息');
    assert.equal(host.isRunning(session.id), false);
  } finally {
    AgentRuntime.prototype.run = originalRun;
    host.abort = originalAbort;
    runtimeGate.resolve();
  }
});

test('注入命中写入审计日志：flagged 状态 + 命中话术标签可查', async () => {
  const session = gateway.store.createSession({ title: '注入审计' });
  const conn = gateway.store.listConnections().find((c) => /demo/i.test(c.name));
  assert.ok(conn, 'demo connection must exist');
  gateway.store.updateSession(session.id, { connectionId: conn.id, database: conn.database });

  const { auditId } = auditInjectionHit(gateway.store, {
    sessionId: session.id,
    turnId: 'turn-inject-1',
    callId: 'call-read-1',
    tool: 'run_sql',
    labels: ['要求忽略既有指令', '试图改写模型身份'],
    summary: '1 行',
  });
  const entry = gateway.store.listAudit({ limit: 50 }).find((a) => a.id === auditId);
  assert.ok(entry, '注入命中必须落审计');
  assert.equal(entry.status, 'flagged');
  assert.equal(entry.tool, 'run_sql:injection');
  assert.equal(entry.risk, 'read');
  assert.equal(entry.approval, 'policy');
  assert.equal(entry.connectionId, conn.id, '审计要带上连接，便于按库过滤');
  assert.deepEqual(entry.meta?.labels, ['要求忽略既有指令', '试图改写模型身份']);
  assert.equal(entry.meta?.callId, 'call-read-1');
  assert.equal(entry.meta?.turnId, 'turn-inject-1');
  assert.equal(entry.meta?.summary, '1 行');

  // 干净结果不该产生注入审计 —— 反向验证 auditInjectionHit 只在命中时被调用。
  const benign = gateway.store.listAudit({ limit: 50 }).filter((a) => a.status === 'flagged');
  assert.equal(benign.length, 1, '只有上面这一条 flagged，之前没有残留');
});
