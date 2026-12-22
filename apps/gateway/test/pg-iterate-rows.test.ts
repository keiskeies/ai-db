import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PostgresDriver } from '../src/drivers/postgres';
import { DbError } from '../src/drivers/types';

/**
 * iterateRows 真流式语义的单元测试：不连真库，向驱动注入假池——假 client 的 query(对象)
 * 收下真实 pg.Query 实例，由测试直接 emit 'row'/'end'/'error' 驱动事件桥。
 * 关注点：批切分与背压（pause/resume）、release 恰好一次、超时/取消/截断的销毁语义。
 */

interface FakeOpts {
  connectErr?: Error;
}

function makeDriver(fake: FakeOpts = {}) {
  const driver = new PostgresDriver({ host: '127.0.0.1', port: 1, user: 'u', password: 'p', database: 'testdb' });
  const state = {
    releases: [] as Array<Error | boolean | undefined>,
    textQueries: [] as string[],
    pauseCount: 0,
    resumeCount: 0,
    query: null as EventEmitter | null,
    connectCalls: 0,
  };
  const client: any = {
    connection: {
      stream: {
        pause: () => { state.pauseCount += 1; },
        resume: () => { state.resumeCount += 1; },
      },
    },
    query(arg: unknown) {
      if (typeof arg === 'string') {
        state.textQueries.push(arg);
        return Promise.resolve({ rows: [], fields: [] });
      }
      state.query = arg as EventEmitter;
      return arg;
    },
    release(err?: Error | boolean) {
      state.releases.push(err);
    },
  };
  const pool = {
    connect: async () => {
      state.connectCalls += 1;
      if (fake.connectErr) throw fake.connectErr;
      return client;
    },
  };
  (driver as unknown as { pools: Map<string, unknown> }).pools.set('testdb', pool);
  return { driver, state };
}

const FIELDS = [{ name: 'id', dataTypeID: 23 }, { name: 'name', dataTypeID: 25 }];
const rowOf = (i: number) => ({ id: i, name: `r${i}` });

function emitRows(q: EventEmitter, from: number, to: number) {
  for (let i = from; i <= to; i += 1) q.emit('row', rowOf(i), { fields: FIELDS });
}

const ticks = (n = 3) => new Promise<void>((r) => { let k = n; const step = () => (k -= 1) <= 0 ? r() : process.nextTick(step); step(); });

test('iterateRows: 正常读完交付一批并 RESET 后回池（release 恰好一次、不带销毁）', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id, name FROM t');
  const p = gen.next();
  await ticks();
  const q = state.query!;
  emitRows(q, 1, 2);
  q.emit('end', { fields: FIELDS, rowCount: 2 });
  const first = await p;
  assert.equal(first.done, false);
  assert.deepEqual(first.value.rows, [[1, 'r1'], [2, 'r2']]);
  assert.deepEqual(first.value.columns, [
    { name: 'id', type: 'integer' },
    { name: 'name', type: 'text' },
  ]);
  const tail = await gen.next();
  assert.equal(tail.done, true);
  assert.deepEqual(state.textQueries, ['SET statement_timeout = 0', 'RESET statement_timeout']);
  assert.deepEqual(state.releases, [undefined]);
});

test('iterateRows: 空表也交付一个带列信息的空批', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id FROM t WHERE false');
  const p = gen.next();
  await ticks();
  state.query!.emit('end', { fields: FIELDS, rowCount: 0 });
  const first = await p;
  assert.equal(first.done, false);
  assert.deepEqual(first.value.rows, []);
  assert.equal(first.value.columns.length, 2);
  const tail = await gen.next();
  assert.equal(tail.done, true);
  assert.deepEqual(state.releases, [undefined]);
});

test('iterateRows: 队列积压到上限暂停 socket，消费方取走一批后复通', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id, name FROM big');
  const p = gen.next();
  await ticks();
  const q = state.query!;
  // 第 1 批在消费方等待中 → 直投；第 2、3 批无人认领 → 队列积压 2 批 → 暂停。
  emitRows(q, 1, 2000);
  const first = await p;
  assert.equal(first.value.rows.length, 2000);
  emitRows(q, 2001, 6000);
  assert.equal(state.pauseCount, 1);
  assert.equal(state.resumeCount, 0);
  const second = await gen.next();
  assert.equal(second.value.rows.length, 2000);
  assert.equal(state.resumeCount, 1);
  const third = await gen.next();
  assert.equal(third.value.rows.length, 2000);
  q.emit('end', { fields: FIELDS, rowCount: 6000 });
  const tail = await gen.next();
  assert.equal(tail.done, true);
  assert.deepEqual(state.releases, [undefined]);
});

test('iterateRows: 达到 maxRows 隐式截断即停，暂停防白读并销毁连接', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id FROM t', [], { maxRows: 3 });
  const p = gen.next();
  await ticks();
  const q = state.query!;
  emitRows(q, 1, 3);
  const first = await p;
  assert.equal(first.value.rows.length, 3);
  // 截断后仍在途的行不得再入批。
  emitRows(q, 4, 5);
  const tail = await gen.next();
  assert.equal(tail.done, true);
  assert.equal(state.pauseCount, 1);
  assert.equal(state.resumeCount, 0);
  assert.deepEqual(state.releases, [true]);
});

test('iterateRows: 消费方提前 return 销毁连接（服务端查询随连接终止）', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id FROM t', [], { maxRows: 2 });
  const p = gen.next();
  await ticks();
  emitRows(state.query!, 1, 2);
  const first = await p;
  assert.equal(first.value.rows.length, 2);
  const ret = await gen.return(undefined);
  assert.equal(ret.done, true);
  assert.deepEqual(state.releases, [true]);
});

test('iterateRows: 逐行空闲看门狗超时 → PG_TIMEOUT 并销毁', async () => {
  const { driver, state } = makeDriver();
  const gen = driver.iterateRows('SELECT id FROM slow', [], { timeoutMs: 60 });
  const p = gen.next();
  await ticks();
  emitRows(state.query!, 1, 1);
  await assert.rejects(p, (err: DbError) => {
    assert.ok(err instanceof DbError);
    assert.equal(err.code, 'PG_TIMEOUT');
    assert.equal(err.status, 504);
    return true;
  });
  assert.deepEqual(state.releases, [true]);
});

test('iterateRows: 在途取消 → ABORTED 并销毁', async () => {
  const { driver, state } = makeDriver();
  const ac = new AbortController();
  const gen = driver.iterateRows('SELECT id FROM t', [], { signal: ac.signal });
  const p = gen.next();
  await ticks();
  ac.abort();
  await assert.rejects(p, (err: DbError) => {
    assert.ok(err instanceof DbError);
    assert.equal(err.code, 'ABORTED');
    return true;
  });
  assert.deepEqual(state.releases, [true]);
});

test('iterateRows: 进入前已取消 → 不碰连接池', async () => {
  const { driver, state } = makeDriver();
  const ac = new AbortController();
  ac.abort();
  const gen = driver.iterateRows('SELECT 1', [], { signal: ac.signal });
  await assert.rejects(gen.next(), (err: DbError) => err instanceof DbError && err.code === 'ABORTED');
  assert.equal(state.connectCalls, 0);
  assert.deepEqual(state.releases, []);
});

test('iterateRows: 查询错误透传 SQLSTATE；57014 映射 PG_TIMEOUT', async () => {
  const a = makeDriver();
  const genA = a.driver.iterateRows('SELECT * FROM nope');
  const pA = genA.next();
  await ticks();
  a.state.query!.emit('error', Object.assign(new Error('relation不存在'), { code: '42P01' }));
  await assert.rejects(pA, (err: DbError) => err instanceof DbError && err.code === '42P01');
  assert.deepEqual(a.state.releases, [true]);

  const b = makeDriver();
  const genB = b.driver.iterateRows('SELECT id FROM t');
  const pB = genB.next();
  await ticks();
  b.state.query!.emit('error', Object.assign(new Error('canceling statement'), { code: '57014' }));
  await assert.rejects(pB, (err: DbError) => err instanceof DbError && err.code === 'PG_TIMEOUT' && err.status === 504);
});

test('iterateRows/run: 池排队超时包装成 POOL_TIMEOUT(504)', async () => {
  const { driver } = makeDriver({ connectErr: new Error('timeout exceeded when trying to connect') });
  const gen = driver.iterateRows('SELECT 1');
  await assert.rejects(gen.next(), (err: DbError) => {
    assert.ok(err instanceof DbError);
    assert.equal(err.code, 'POOL_TIMEOUT');
    assert.equal(err.status, 504);
    return true;
  });
  // run 路径共用 acquireClient，同样拿到 POOL_TIMEOUT 而不是裸 Error。
  await assert.rejects(driver.runParams('SELECT 1', []), (err: DbError) => err instanceof DbError && err.code === 'POOL_TIMEOUT');
});

const PG_PORT = process.env.AIDB_TEST_PG_TX_PORT ? Number(process.env.AIDB_TEST_PG_TX_PORT) : undefined;
const PG_PASSWORD = process.env.AIDB_TEST_PG_TX_PASSWORD ?? 'testpass';

test('iterateRows: 真库全保真读（AIDB_TEST_PG_TX_PORT 门控）', async (t) => {
  if (!PG_PORT) {
    t.skip('未设置 AIDB_TEST_PG_TX_PORT');
    return;
  }
  const driver = new PostgresDriver({ host: '127.0.0.1', port: PG_PORT, user: 'postgres', password: PG_PASSWORD, database: 'postgres' });
  const seen: number[] = [];
  for await (const batch of driver.iterateRows('SELECT generate_series(1, 5000) AS n')) {
    for (const row of batch.rows) seen.push(Number(row[0]));
  }
  assert.equal(seen.length, 5000);
  assert.equal(seen[0], 1);
  assert.equal(seen[4999], 5000);
  await driver.close?.();
});