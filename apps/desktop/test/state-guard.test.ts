import assert from 'node:assert/strict';
import test, { after, beforeEach } from 'node:test';

/**
 * P1-3/P1-4/P1-5：SQL 草稿防抖、脏标签关闭守卫、事务会话提升到 store。
 * store.ts 在导入时读 localStorage/location，浏览器替身必须在 import 前装好。
 */
type Route = { status?: number; body?: unknown };

const ctx = await (async () => {
  const mem = new Map<string, string>();
  const calls: Array<{ path: string; body?: string }> = [];
  const routes = new Map<string, Route>();
  globalThis.location = { hash: '#token=t', pathname: '/', search: '' } as unknown as Location;
  globalThis.history = { replaceState() {} } as unknown as History;
  globalThis.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  } as unknown as Storage;
  globalThis.EventSource = class { addEventListener() {} close() {} } as unknown as typeof EventSource;
  globalThis.fetch = (async (input: any, init: any) => {
    const path = String(input);
    calls.push({ path, body: typeof init?.body === 'string' ? init.body : undefined });
    const route = routes.get(path) ?? { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(route.body ?? { ok: true }), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const store = await import('../src/store');
  return { store, mem, calls, routes };
})();

const { useApp, isTabDirty, scheduleSqlDraft, flushSqlDraft, flushAllSqlDrafts, cancelSqlDraft, flushPersistTabs } = ctx.store;
const { mem, calls, routes } = ctx;
const state = () => useApp.getState();
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const WELCOME = { id: 'welcome', kind: 'welcome' as const, title: '欢迎' };
const queryTab = (over: Record<string, unknown> = {}) => ({
  id: 'q1', kind: 'query' as const, title: '查询 1', connectionId: 'c1', sql: 'select 1', savedSql: 'select 1', ...over,
});

beforeEach(() => {
  ctx.routes.clear();
  ctx.calls.length = 0;
  useApp.setState({ tabs: [WELCOME], activeTabId: 'welcome', txByConnection: {}, toasts: [] });
});

after(() => {
  useApp.setState({ tabs: [WELCOME], activeTabId: 'welcome', txByConnection: {}, toasts: [] });
  globalThis.EventSource = undefined as unknown as typeof EventSource;
});

test('isTabDirty：只有编辑后偏离已保存基线的 query 才算脏', () => {
  assert.equal(isTabDirty(queryTab()), false);
  assert.equal(isTabDirty(queryTab({ sql: 'select 2' })), true);
  // 旧存档没有 savedSql：不能一恢复就报警
  assert.equal(isTabDirty({ id: 'q2', kind: 'query', title: '旧', connectionId: 'c1', sql: 'select 1' }), false);
  assert.equal(isTabDirty({ id: 'd1', kind: 'design', title: '设计', connectionId: 'c1', table: 't' }), false);
  assert.equal(isTabDirty({ id: 'd1', kind: 'design', title: '设计', connectionId: 'c1', table: 't', dirty: true }), true);
  assert.equal(isTabDirty(WELCOME), false);
});

test('scheduleSqlDraft 防抖后写回 tab.sql，flush 立即写、cancel 丢弃', async () => {
  useApp.setState({ tabs: [queryTab()], activeTabId: 'q1' });
  scheduleSqlDraft('q1', 'select 42');
  assert.equal(state().tabs[0].kind === 'query' && (state().tabs[0] as any).sql, 'select 1', '防抖期内不写');
  await wait(500);
  assert.equal((state().tabs[0] as any).sql, 'select 42');

  scheduleSqlDraft('q1', 'flush me');
  flushSqlDraft('q1');
  assert.equal((state().tabs[0] as any).sql, 'flush me');

  scheduleSqlDraft('q1', 'must not land');
  cancelSqlDraft('q1');
  await wait(500);
  assert.equal((state().tabs[0] as any).sql, 'flush me');
});

test('flushAllSqlDrafts 把多个标签的待写草稿一次落盘', async () => {
  useApp.setState({
    tabs: [WELCOME, queryTab({ id: 'q1' }), queryTab({ id: 'q2', title: '查询 2', sql: 'a', savedSql: 'a' })],
    activeTabId: 'q1',
  });
  scheduleSqlDraft('q1', 'b1');
  scheduleSqlDraft('q2', 'b2');
  flushAllSqlDrafts();
  assert.equal((state().tabs.find((t: any) => t.id === 'q1') as any).sql, 'b1');
  assert.equal((state().tabs.find((t: any) => t.id === 'q2') as any).sql, 'b2');
});

test('flushPersistTabs 跳过 welcome 立即写 localStorage', () => {
  useApp.setState({ tabs: [WELCOME, queryTab()], activeTabId: 'q1' });
  flushPersistTabs();
  const saved = JSON.parse(mem.get('aidb.ui') ?? '{}');
  assert.ok(Array.isArray(saved.tabs));
  assert.equal(saved.tabs.length, 1);
  assert.equal(saved.tabs[0].id, 'q1');
  assert.equal(saved.activeTabId, 'q1');
});

test('dirty 标签 closeTab 不会静默关闭；干净的立即关闭', async () => {
  useApp.setState({ tabs: [WELCOME, queryTab({ sql: 'changed', savedSql: 'select 1' })], activeTabId: 'q1' });
  state().closeTab('q1');
  await wait(30);
  assert.ok(state().tabs.some((t: any) => t.id === 'q1'), '未确认前必须保留');

  useApp.setState({ tabs: [WELCOME, queryTab()], activeTabId: 'q1' });
  state().closeTab('q1');
  assert.deepEqual(state().tabs.map((t: any) => t.id), ['welcome']);
});

test('dirty 标签拦截 closeOtherTabs / closeAllTabs；无脏标签正常执行', async () => {
  useApp.setState({ tabs: [WELCOME, queryTab({ sql: 'x', savedSql: 'y' }), queryTab({ id: 'q2', title: '查询 2', sql: 'x', savedSql: 'y' })], activeTabId: 'q1' });
  state().closeOtherTabs('q1');
  await wait(30);
  assert.equal(state().tabs.length, 3, '关闭其它遇到脏标签要等确认');

  useApp.setState({ tabs: [WELCOME, queryTab({ sql: 'x', savedSql: 'y' })], activeTabId: 'q1' });
  state().closeAllTabs();
  await wait(30);
  assert.equal(state().tabs.length, 2, '关闭全部遇到脏标签要等确认');

  useApp.setState({ tabs: [WELCOME, queryTab(), queryTab({ id: 'q2', title: '查询 2' })], activeTabId: 'q1' });
  state().closeAllTabs();
  assert.deepEqual(state().tabs.map((t: any) => t.id), ['welcome']);
});

test('事务会话按连接放进 store：begin 成功建立、commit 成功后清除', async () => {
  routes.set('/api/tx/begin', { body: { result: { sessionId: 'c1:1' } } });
  routes.set('/api/tx/commit', { body: { result: { sessionId: 'c1:1', committed: true } } });
  await state().beginTransaction('c1', 'main');
  const tx = state().txByConnection.c1;
  assert.ok(tx, '开始事务后 store 里应有会话');
  assert.match(tx.sessionId, /^c1:/);
  assert.equal(tx.database, 'main');
  assert.equal(calls.filter((c: any) => c.path === '/api/tx/begin').length, 1);

  // 已开启时再点 begin 不应重复发请求
  await state().beginTransaction('c1', 'main');
  assert.equal(calls.filter((c: any) => c.path === '/api/tx/begin').length, 1);

  await state().finishTransaction('c1', 'commit');
  assert.equal(state().txByConnection.c1, undefined);
  assert.equal(calls.filter((c: any) => c.path === '/api/tx/commit').length, 1);
});

test('rollback 走 /api/tx/rollback；begin 失败不建立会话', async () => {
  routes.set('/api/tx/begin', { body: { result: { sessionId: 'c1:2' } } });
  routes.set('/api/tx/rollback', { body: { result: { sessionId: 'c1:2', rolledBack: true } } });
  await state().beginTransaction('c1');
  await state().finishTransaction('c1', 'rollback');
  assert.equal(calls.filter((c: any) => c.path === '/api/tx/rollback').length, 1);
  assert.equal(state().txByConnection.c1, undefined);

  routes.set('/api/tx/begin', { status: 500, body: { error: { message: 'boom', code: 'BOOM' } } });
  await state().beginTransaction('c1');
  assert.equal(state().txByConnection.c1, undefined);
  assert.ok(state().toasts.some((toast: any) => toast.kind === 'error'));
});
