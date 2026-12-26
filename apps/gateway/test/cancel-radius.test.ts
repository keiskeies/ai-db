import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DEFAULT_SETTINGS } from '@aidb/core';
import { ConnectionManager } from '../src/manager';
import { Store } from '../src/store';
import { DbError } from '../src/drivers/types';
import { ExecutionConnectionRegistry, MysqlDriver } from '../src/drivers/mysql';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-cancel-radius-'));
  for (const name of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(dir, name), { recursive: true });
  const config = {
    version: '0', home: dir, dbPath: join(dir, 'aidb.db'), host: '127.0.0.1', port: 0,
    token: 't', secret: 'secret', demoDir: join(dir, 'demo'), exportDir: join(dir, 'exports'),
    importDir: join(dir, 'imports'), backupDir: join(dir, 'backups'), attachmentDir: join(dir, 'attachments'),
    staticDir: join(dir, 'static'), production: false,
  };
  const store = new Store(config.dbPath, config.secret);
  const manager = new ConnectionManager(store, config, () => DEFAULT_SETTINGS);
  return {
    dir, config, store, manager,
    cleanup: async () => {
      await manager.closeAll();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 假池连接：destroy 计数并让挂载的流自然收尾（驱动侧 promise 得以落定）；release 计数。 */
function fakeConnection() {
  const stream = new Readable({ objectMode: true, read() {} });
  const conn: any = {
    destroyed: 0,
    released: 0,
    destroy() {
      conn.destroyed += 1;
      try { stream.push(null); } catch { /* 已销毁时忽略 */ }
    },
    release() { conn.released += 1; },
    // acquire() 对新连接跑一次 SET SESSION（promise 形态即可）。
    query: async () => [[], []],
  };
  conn.connection = {
    query: () => ({ stream: () => stream, on: () => conn.connection }),
    destroy: () => conn.destroy(),
  };
  return { conn, stream };
}

function fakeDriver() {
  return new MysqlDriver({ host: '127.0.0.1', port: 1, user: 'u', database: 'db' });
}

/** 等驱动完成 acquire + SET SESSION + 登记（跨多个宏任务）。 */
async function waitRegistered(driver: any, executionId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (driver.execConnections.byExecution.get(executionId)?.size) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`登记未在预期时间内出现: ${executionId}`);
}

test('registry：并发登记互不串扰，点名销毁只杀本执行的连接', () => {
  const registry = new ExecutionConnectionRegistry();
  const a = fakeConnection().conn;
  const b = fakeConnection().conn;
  const c = fakeConnection().conn;
  const releaseA1 = registry.register('e1', a);
  registry.register('e1', b);
  registry.register('e2', c);
  assert.equal(registry.destroy('e1'), 2);
  assert.equal(a.destroyed, 1);
  assert.equal(b.destroyed, 1);
  assert.equal(c.destroyed, 0, '其它执行的连接不被连坐');
  assert.equal(registry.destroy('e1'), 0, '销毁后条目已清，重复点名返回 0');
  assert.equal(registry.destroy('e2'), 1);
  assert.equal(c.destroyed, 1);
  releaseA1();
  assert.equal(registry.destroy('e1'), 0, '反登记函数幂等且无残留');
});

test('registry：反登记后点名落空；未登记的执行返回 0（调用方据此回落整池）', () => {
  const registry = new ExecutionConnectionRegistry();
  const conn = fakeConnection().conn;
  const release = registry.register('e1', conn);
  release();
  release();
  assert.equal(registry.destroy('e1'), 0);
  assert.equal(conn.destroyed, 0);
  assert.equal(registry.destroy('never-registered'), 0);
});

test('registry：一条连接被多个执行登记时，点名销毁清空它的全部条目', () => {
  const registry = new ExecutionConnectionRegistry();
  const shared = fakeConnection().conn;
  registry.register('e1', shared);
  const releaseE2 = registry.register('e2', shared);
  assert.equal(registry.destroy('e1'), 1);
  assert.equal(shared.destroyed, 1);
  // 连接已死，其全部登记条目一并清除：点名 e2 不再报数、也不重复 destroy。
  assert.equal(registry.destroy('e2'), 0);
  assert.equal(shared.destroyed, 1);
  releaseE2();
});

test('mysql runParams：带 executionId 的在途查询可被点名销毁，不影响同池其它执行', async () => {
  const driver = fakeDriver();
  const inFlight = fakeConnection();
  const idle = fakeConnection();
  let calls = 0;
  const state = driver as any;
  state.pools.set('db', {
    getConnection: async () => (calls++ === 0 ? inFlight.conn : idle.conn),
    end: async () => undefined,
  });
  const pending = driver.runParams('SELECT SLEEP(60)', [], { database: 'db', executionId: 'e1', timeoutMs: 60000 });
  await waitRegistered(driver, 'e1');
  assert.equal(driver.destroyExecutionConnections('unknown'), 0, '未登记执行返回 0');
  assert.equal(driver.destroyExecutionConnections('e1'), 1);
  assert.equal(inFlight.conn.destroyed, 1);
  const result = await pending;
  assert.equal(result.rowCount, 0, '销毁后流自然收尾，runParams 正常落定');
  assert.equal(inFlight.conn.released, 1, '销毁后仍走 release，既有排队收敛逻辑不受影响');
  // 第二次查询不带 executionId：永不登记，点名永远落空。
  const second = driver.runParams('SELECT 1', [], { database: 'db', timeoutMs: 60000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(driver.destroyExecutionConnections('e2'), 0);
  assert.equal(driver.destroyExecutionConnections('e1'), 0, '第一次执行结束后无残留登记');
  idle.conn.destroy();
  await second;
  await driver.close();
});

test('mysql iterateRows：长读连接同样登记，取消可掐断源端 SELECT，结束后无残留', async () => {
  const driver = fakeDriver();
  const reader = fakeConnection();
  const state = driver as any;
  state.pools.set('db', { getConnection: async () => reader.conn, end: async () => undefined });
  const gen = driver.iterateRows('SELECT * FROM big', [], { database: 'db', executionId: 'e1', timeoutMs: 60000 });
  const first = gen.next(); // 启动生成器体：acquire → 登记 → for await 等待下一行
  await waitRegistered(driver, 'e1');
  assert.equal(driver.destroyExecutionConnections('e1'), 1, '取消能掐断源端长读 SELECT');
  assert.equal(reader.conn.destroyed, 1);
  const firstResult = await first;
  assert.equal(firstResult.done, false, 'registry 销毁 push(null) 让流自然结束并吐出空末批');
  await gen.return(undefined as never);
  assert.equal(reader.conn.released, 1, 'drained 后归还');
  assert.equal(driver.destroyExecutionConnections('e1'), 0, '生成器关闭后无残留登记');
  await driver.close();
});

test('mysql 排队超时（T16）：POOL_TIMEOUT 带可操作 hint，迟到连接照旧归还', async () => {
  const driver = fakeDriver();
  const state = driver as any;
  state.acquireTimeoutMs = 20;
  let lateRelease: (() => void) | undefined;
  const late = fakeConnection();
  state.pools.set('db', {
    getConnection: () => new Promise((resolve) => { lateRelease = () => resolve(late.conn); }),
    end: async () => undefined,
  });
  await assert.rejects(
    driver.runParams('SELECT 1', [], { database: 'db' }),
    (err: unknown) => {
      assert.ok(err instanceof DbError);
      assert.equal((err as DbError).code, 'POOL_TIMEOUT');
      assert.match(String((err as DbError).hint), /同连接并发任务过多[\s\S]*错峰/);
      return true;
    },
  );
  lateRelease?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(late.conn.released, 1, '排队超时后迟到的连接仍被归还，池名额不泄漏');
  await driver.close();
});

test('manager 取消：点名销毁命中时跳过整池销毁与 close', async () => {
  const { manager, cleanup } = setup();
  const state = manager as any;
  let poolDestroyed = 0;
  let closed = 0;
  state.destroyDriverConnections = () => { poolDestroyed += 1; };
  state.close = async () => { closed += 1; };
  state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: undefined, inTx: false });
  state.clients.set('c1', {
    driver: { destroyExecutionConnections: (id: string) => (id === 'e1' ? 1 : 0) },
    close: async () => undefined,
  });
  try {
    assert.equal(manager.cancelExecution('e1'), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(poolDestroyed, 0, '点名命中后不再整池连坐');
    assert.equal(closed, 0, '点名命中后连接缓存保留，同连接其它会话不受影响');
    assert.equal(state.abandonedExecutions.has('e1'), true, '取消态仍照常登记');
  } finally {
    await cleanup();
  }
});

test('manager 取消：点名返回 0 / 抛错 / 驱动未实现，一律回落整池销毁 + close', async () => {
  const cases: Array<{ name: string; driver: any }> = [
    { name: '返回 0', driver: { destroyExecutionConnections: () => 0 } },
    { name: '抛错', driver: { destroyExecutionConnections: () => { throw new Error('boom'); } } },
    { name: '未实现（pg 等）', driver: {} },
  ];
  for (const item of cases) {
    const { manager, cleanup } = setup();
    const state = manager as any;
    let poolDestroyed = 0;
    let closed = 0;
    state.destroyDriverConnections = () => { poolDestroyed += 1; };
    state.close = async () => { closed += 1; };
    state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: undefined, inTx: false });
    state.clients.set('c1', { driver: item.driver, close: async () => undefined });
    try {
      assert.equal(manager.cancelExecution('e1'), true, item.name);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(poolDestroyed, 1, `${item.name}：回落整池 destroy`);
      assert.equal(closed, 1, `${item.name}：回落 close，与今日行为一致`);
    } finally {
      await cleanup();
    }
  }
});

test('manager 取消：事务执行既不点名也不整池销毁（语义不变）', async () => {
  const { manager, cleanup } = setup();
  const state = manager as any;
  let poolDestroyed = 0;
  let closed = 0;
  let named = 0;
  state.destroyDriverConnections = () => { poolDestroyed += 1; };
  state.close = async () => { closed += 1; };
  state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: 's1', inTx: true });
  state.clients.set('c1', {
    driver: { destroyExecutionConnections: () => { named += 1; return 1; } },
    close: async () => undefined,
  });
  try {
    assert.equal(manager.cancelExecution('e1'), true);
    assert.equal(named, 0, '事务分支在点名销毁之前就返回');
    assert.equal(poolDestroyed, 0);
    assert.equal(closed, 0);
    assert.equal(state.activeExecutions.get('e1').abandoned, true);
  } finally {
    await cleanup();
  }
});

test('manager 取消：未知执行仍返回 false（行为不变）', async () => {
  const { manager, cleanup } = setup();
  try {
    assert.equal(manager.cancelExecution('ghost'), false);
  } finally {
    await cleanup();
  }
});

test('manager 取消：同连接有事务会话时，非事务查询仍点名销毁自己的连接（不误伤事务）', async () => {
  const { manager, cleanup } = setup();
  const state = manager as any;
  let poolDestroyed = 0;
  let closed = 0;
  const named: string[] = [];
  state.destroyDriverConnections = () => { poolDestroyed += 1; };
  state.close = async () => { closed += 1; };
  state.txSessions.set('s1', {
    connectionId: 'c1', database: 'app', startedAt: Date.now(), lastUsedAt: Date.now(),
  });
  state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: undefined, inTx: false });
  state.clients.set('c1', {
    driver: { destroyExecutionConnections: (id: string) => { named.push(id); return id === 'e1' ? 1 : 0; } },
    close: async () => undefined,
  });
  try {
    assert.equal(manager.cancelExecution('e1'), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(named, ['e1'], '同连接有事务会话时仍尝试按 executionId 点名取消');
    assert.equal(poolDestroyed, 0, '点名命中后不得整池销毁');
    assert.equal(closed, 0, '不得关闭连接（会回滚同连接上的事务会话）');
    assert.equal(state.txSessions.has('s1'), true, '同连接事务会话保留');
    assert.equal(state.activeExecutions.get('e1').abandoned, true);
    assert.equal(state.abandonedExecutions.has('e1'), true);
  } finally {
    await cleanup();
  }
});

test('manager 取消：同连接有事务会话且点名落空/抛错/未实现时，不回退整池销毁也不 close', async () => {
  const cases: Array<{ name: string; driver: any }> = [
    { name: '返回 0', driver: { destroyExecutionConnections: () => 0 } },
    { name: '抛错', driver: { destroyExecutionConnections: () => { throw new Error('boom'); } } },
    { name: '未实现（pg 等）', driver: {} },
  ];
  for (const item of cases) {
    const { manager, cleanup } = setup();
    const state = manager as any;
    let poolDestroyed = 0;
    let closed = 0;
    state.destroyDriverConnections = () => { poolDestroyed += 1; };
    state.close = async () => { closed += 1; };
    state.txSessions.set('s1', { connectionId: 'c1', startedAt: Date.now(), lastUsedAt: Date.now() });
    state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: undefined, inTx: false });
    state.clients.set('c1', { driver: item.driver, close: async () => undefined });
    try {
      assert.equal(manager.cancelExecution('e1'), true, item.name);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(poolDestroyed, 0, `${item.name}：有事务会话时绝不整池 destroy`);
      assert.equal(closed, 0, `${item.name}：有事务会话时绝不 close`);
      assert.equal(state.txSessions.has('s1'), true, `${item.name}：事务会话未被清除`);
      assert.equal(state.activeExecutions.get('e1').abandoned, true, `${item.name}：标记放弃结果`);
    } finally {
      await cleanup();
    }
  }
});

test('manager 取消：事务会话在别的连接时不阻止本连接的回退销毁', async () => {
  const { manager, cleanup } = setup();
  const state = manager as any;
  let poolDestroyed = 0;
  let closed = 0;
  state.destroyDriverConnections = () => { poolDestroyed += 1; };
  state.close = async () => { closed += 1; };
  state.txSessions.set('s1', { connectionId: 'c2', startedAt: Date.now(), lastUsedAt: Date.now() });
  state.activeExecutions.set('e1', { connectionId: 'c1', sessionId: undefined, inTx: false });
  state.clients.set('c1', { driver: {}, close: async () => undefined });
  try {
    assert.equal(manager.cancelExecution('e1'), true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(poolDestroyed, 1);
    assert.equal(closed, 1);
    assert.equal(state.txSessions.has('s1'), true, '别的连接上的事务会话不受影响');
  } finally {
    await cleanup();
  }
});
