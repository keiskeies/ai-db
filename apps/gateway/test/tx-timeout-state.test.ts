import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { MysqlDriver } from '../src/drivers/mysql';
import { PostgresDriver } from '../src/drivers/postgres';
import { DbError } from '../src/drivers/types';

/**
 * P2-7 / P2-8：事务结束失败必须销毁连接；事务内超时后会话必须明确不可继续（TX_ABORTED），
 * 且只放行 ROLLBACK 清理。全部使用假连接，不需要活库。
 */

/* ---------------- PostgreSQL ---------------- */

interface FakePgQuery { text: string; emit: (event: string, ...args: unknown[]) => boolean }

function emitPgRows(query: FakePgQuery, res: { rows?: any[]; fields?: any[]; rowCount?: number } | undefined) {
  if (!res) return;
  for (const row of res.rows ?? []) query.emit('row', row, { fields: res.fields ?? [] });
  query.emit('end', { fields: res.fields ?? [], rowCount: res.rowCount ?? res.rows?.length ?? 0 });
}

function fakePg(handler: (text: string) => any) {
  const calls: string[] = [];
  const client: any = {
    released: 0,
    destroyed: 0,
    query(q: any) {
      if (typeof q === 'string') {
        calls.push(q);
        try {
          const out = handler(q);
          return out && typeof out.then === 'function' ? out : Promise.resolve(out);
        } catch (err) {
          return Promise.reject(err);
        }
      }
      calls.push(q.text);
      let out: any;
      try {
        out = handler(q.text);
      } catch (err) {
        setImmediate(() => q.emit('error', err));
        return q;
      }
      if (out && typeof out.then === 'function') {
        out.then((res: any) => emitPgRows(q, res), (err: any) => q.emit('error', err));
        return q;
      }
      setImmediate(() => emitPgRows(q, out));
      return q;
    },
    release(err?: unknown) {
      if (err) this.destroyed += 1;
      else this.released += 1;
    },
  };
  const driver = new PostgresDriver({ host: 'fake', port: 0, user: 'fake', database: 'db' });
  (driver as any).pool = () => ({ connect: async () => client });
  return { driver, client, calls };
}

const pgRow = { rows: [{ id: 1 }], fields: [{ name: 'id', dataTypeID: 23 }], rowCount: 1 };

test('P2-7 PG：COMMIT 失败必须 release(true) 销毁连接，不能回池', async () => {
  const { driver, client } = fakePg((text) => {
    if (text === 'COMMIT') throw new Error('serialization failure');
    return text.startsWith('SELECT') ? pgRow : { rows: [] };
  });
  await driver.beginTransaction('s');
  await driver.runInTransaction('s', 'SELECT * FROM t', []);
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_COMMIT');
  assert.equal(client.destroyed, 1);
  assert.equal(client.released, 0);
});

test('P2-7 PG：ROLLBACK 失败同样销毁连接；成功 COMMIT 才正常归还', async () => {
  const ok = fakePg((text) => (text.startsWith('SELECT') ? pgRow : { rows: [] }));
  await ok.driver.beginTransaction('s');
  await ok.driver.commitTransaction('s');
  assert.equal(ok.client.released, 1);
  assert.equal(ok.client.destroyed, 0);

  const bad = fakePg((text) => {
    if (text === 'ROLLBACK') throw new Error('connection lost');
    return { rows: [] };
  });
  await bad.driver.beginTransaction('s');
  await assert.rejects(bad.driver.rollbackTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ROLLBACK');
  assert.equal(bad.client.destroyed, 1);
  assert.equal(bad.client.released, 0);
});

test('P2-8 PG：事务内看门狗超时 → PG_TIMEOUT + 连接销毁 + 后续 run/commit 报 TX_ABORTED，ROLLBACK 可清理', async () => {
  const { driver, client, calls } = fakePg((text) => (text.startsWith('SELECT') ? new Promise(() => undefined) : { rows: [] }));
  await driver.beginTransaction('s');
  await assert.rejects(
    driver.runInTransaction('s', 'SELECT * FROM t', [], { timeoutMs: 60 }),
    (err: unknown) => (err as DbError).code === 'PG_TIMEOUT' && (err as DbError).status === 504,
  );
  assert.equal(client.destroyed, 1, '事务内看门狗到期必须销毁连接');
  await assert.rejects(driver.runInTransaction('s', 'SELECT 1', []), (err: unknown) => {
    assert.equal((err as DbError).code, 'TX_ABORTED');
    assert.match((err as DbError).hint ?? '', /ROLLBACK/);
    return true;
  });
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ABORTED');
  assert.equal(calls.includes('COMMIT'), false, '中毒后绝不能向 PG 发 COMMIT');
  await driver.rollbackTransaction('s');
  assert.equal(calls.includes('ROLLBACK'), false, '连接已销毁，ROLLBACK 只清理墓碑不发包');
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_NOT_FOUND');
  assert.equal((driver as any).txPoisoned.size, 0);
  assert.equal((driver as any).txClients.size, 0);
});

test('P2-8 PG：服务端 57014 超时 → PG_TIMEOUT + TX_ABORTED；ROLLBACK 走真实回滚后销毁', async () => {
  const { driver, client, calls } = fakePg((text) => {
    if (text === 'SELECT * FROM t') throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    return { rows: [] };
  });
  await driver.beginTransaction('s');
  await assert.rejects(
    driver.runInTransaction('s', 'SELECT * FROM t', [], { timeoutMs: 1000 }),
    (err: unknown) => (err as DbError).code === 'PG_TIMEOUT',
  );
  assert.equal(client.destroyed, 0);
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ABORTED');
  await driver.rollbackTransaction('s');
  assert.ok(calls.includes('ROLLBACK'), '连接还在，ROLLBACK 必须实际发出以清除 aborted 事务');
  assert.equal(client.destroyed, 1, '中毒会话即使回滚成功也销毁连接，防在途状态影响下一个借用者');
  assert.equal(client.released, 0);
});

/* ---------------- MySQL ---------------- */

function mysqlFake(handler: (sql: string) => any) {
  const calls: string[] = [];
  const conn: any = {
    released: 0,
    destroyed: 0,
    committed: 0,
    rolledBack: 0,
    async beginTransaction() {
      calls.push('BEGIN');
    },
    async commit() {
      calls.push('COMMIT');
      conn.committed += 1;
      const out = handler('COMMIT');
      if (out instanceof Error) throw out;
    },
    async rollback() {
      calls.push('ROLLBACK');
      conn.rolledBack += 1;
      const out = handler('ROLLBACK');
      if (out instanceof Error) throw out;
    },
    query(opts: { sql: string }) {
      const sql = opts.sql;
      calls.push(sql);
      const stream = new Readable({ objectMode: true, read() {} });
      const query: any = { stream: () => stream, on: () => query };
      const out = handler(sql);
      if (out && typeof out.then === 'function') {
        out.then(
          (rows: any[]) => { stream.emit('fields', [{ name: 'id', type: 3 }]); for (const row of rows) stream.push(row); stream.push(null); },
          (err: any) => stream.emit('error', err),
        );
      } else if (out instanceof Error) {
        setImmediate(() => stream.emit('error', out));
      } else if (Array.isArray(out)) {
        setImmediate(() => { stream.emit('fields', [{ name: 'id', type: 3 }]); for (const row of out) stream.push(row); stream.push(null); });
      }
      return query;
    },
    release() { conn.released += 1; },
    destroy() { conn.destroyed += 1; },
  };
  const driver = new MysqlDriver({ host: 'fake', port: 0, user: 'fake' });
  // 不真正建 mysql2 Pool（它自带 60s 空闲巡检定时器，会让测试进程挂住）；
  // 事务路径直接走 acquire 的假连接。
  (driver as any).pool = () => ({}) as any;
  (driver as any).acquire = async () => conn;
  return { driver, conn, calls };
}

test('P2-7 MySQL：COMMIT 失败 destroy 不回池；成功 COMMIT 正常 release', async () => {
  const ok = mysqlFake(() => [{ id: 1 }]);
  await ok.driver.beginTransaction('s');
  await ok.driver.runInTransaction('s', 'SELECT * FROM t', []);
  await ok.driver.commitTransaction('s');
  assert.equal(ok.conn.committed, 1);
  assert.equal(ok.conn.released, 1);
  assert.equal(ok.conn.destroyed, 0);

  const bad = mysqlFake((text) => (text === 'COMMIT' ? new Error('commit failed') : []));
  await bad.driver.beginTransaction('s');
  await assert.rejects(bad.driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_COMMIT');
  assert.equal(bad.conn.destroyed, 1);
  assert.equal(bad.conn.released, 0);

  const badRollback = mysqlFake((text) => (text === 'ROLLBACK' ? new Error('rollback failed') : []));
  await badRollback.driver.beginTransaction('s');
  await assert.rejects(badRollback.driver.rollbackTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ROLLBACK');
  assert.equal(badRollback.conn.destroyed, 1);
  assert.equal(badRollback.conn.released, 0);
});

test('P2-8 MySQL：事务内看门狗超时 → MYSQL_TIMEOUT + 连接销毁 + 后续 run/commit 报 TX_ABORTED，ROLLBACK 可清理', async () => {
  const { driver, conn, calls } = mysqlFake((sql) => (sql.startsWith('SELECT') ? new Promise(() => undefined) : []));
  await driver.beginTransaction('s');
  await assert.rejects(
    driver.runInTransaction('s', 'SELECT * FROM t', [], { timeoutMs: 60 }),
    (err: unknown) => (err as DbError).code === 'MYSQL_TIMEOUT' && (err as DbError).status === 504,
  );
  assert.equal(conn.destroyed, 1, '事务内看门狗到期必须销毁连接');
  await assert.rejects(driver.runInTransaction('s', 'SELECT 1', []), (err: unknown) => {
    assert.equal((err as DbError).code, 'TX_ABORTED');
    assert.match((err as DbError).hint ?? '', /ROLLBACK/);
    return true;
  });
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ABORTED');
  assert.equal(calls.includes('COMMIT'), false, '中毒后绝不能发 COMMIT');
  await driver.rollbackTransaction('s');
  assert.equal(calls.includes('ROLLBACK'), false, '连接已销毁，ROLLBACK 只清理墓碑不发包');
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_NOT_FOUND');
  assert.equal((driver as any).txPoisoned.size, 0);
  assert.equal((driver as any).txConnections.size, 0);
});

test('P2-8 MySQL：服务端 ER_QUERY_TIMEOUT → 事务中毒；ROLLBACK 成功后仍销毁（连接状态不可信）', async () => {
  const { driver, conn, calls } = mysqlFake((sql) => {
    if (sql.startsWith('SELECT')) return Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { code: 'ER_QUERY_TIMEOUT', errno: 3024 });
    return [];
  });
  await driver.beginTransaction('s');
  await assert.rejects(
    driver.runInTransaction('s', 'SELECT * FROM t', [], { timeoutMs: 1000 }),
    (err: unknown) => (err as DbError).code === 'ER_QUERY_TIMEOUT',
  );
  assert.equal(conn.destroyed, 0, '服务端只掐语句，连接仍在');
  await assert.rejects(driver.commitTransaction('s'), (err: unknown) => (err as DbError).code === 'TX_ABORTED');
  await driver.rollbackTransaction('s');
  assert.ok(calls.includes('ROLLBACK'), '连接还在，ROLLBACK 必须实际发出');
  assert.equal(conn.destroyed, 1, '中毒会话即使回滚成功也销毁连接，防止在途状态污染下一个借用者');
  assert.equal(conn.released, 0);
});

test('MySQL 3.27 无结果集语句：fields 事件为 undefined 时 INSERT/DDL 必须正常完成，不能误报 MYSQL_TIMEOUT', async () => {
  // 回归：mysql2 3.27 的 query.stream 对无结果集语句先 emit('fields', undefined)，
  // 原处理器 for (const f of fields) 抛 TypeError，promise 永远不 settle，30s 后误报超时。
  const calls: string[] = [];
  const conn: any = {
    released: 0,
    destroyed: 0,
    async beginTransaction() { calls.push('BEGIN'); },
    async commit() { calls.push('COMMIT'); },
    async rollback() { calls.push('ROLLBACK'); },
    query(opts: { sql: string }) {
      calls.push(opts.sql);
      const stream = new Readable({ objectMode: true, read() {} });
      const query: any = { stream: () => stream, on: () => query };
      setImmediate(() => {
        stream.emit('fields', undefined);
        stream.push({ fieldCount: 0, affectedRows: 1, insertId: 0, info: '', serverStatus: 2, warningStatus: 0, changedRows: 1 });
        stream.push(null);
      });
      return query;
    },
    release() { conn.released += 1; },
    destroy() { conn.destroyed += 1; },
  };
  const driver = new MysqlDriver({ host: 'fake', port: 0, user: 'fake' });
  (driver as any).pool = () => ({}) as any;
  (driver as any).acquire = async () => conn;
  const res = await driver.run('INSERT INTO t VALUES (1)', { timeoutMs: 5000 });
  assert.equal(res.rowCount, 0);
  assert.equal(res.affected, 1);
  assert.equal(res.columns.length, 0);
  assert.equal(conn.released, 1);
  assert.equal(conn.destroyed, 0);
});
