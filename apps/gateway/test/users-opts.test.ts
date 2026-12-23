import test from 'node:test';
import assert from 'node:assert/strict';
import { listUsers, manageUser } from '../src/features/users';

const Q = (columns: string[], rows: unknown[][]): any => ({ columns: columns.map((name) => ({ name })), rows, rowCount: rows.length, durationMs: 1 });
const BATCH = (result: any): any => ({ sets: [result], messages: [], durationMs: 1 });

test('listUsers: 把 signal/executionId 透传给 manager.query', async () => {
  const opts: any[] = [];
  const manager = {
    query: async (_id: string, sql: string, o: any) => {
      opts.push({ sql, o });
      return BATCH(Q(['rolname', 'rolsuper', 'rolcreaterole', 'rolcreatedb', 'rolcanlogin'], [['app', 'f', 'f', 'f', 't']]));
    },
  } as any;
  const store = { getConnection: () => ({ id: 'p', name: 'p', engine: 'postgresql', database: 'app' }) } as any;
  const controller = new AbortController();
  const result = await listUsers(store, manager, 'p', { signal: controller.signal, executionId: 'exec-7' });
  assert.equal(result.supported, true);
  assert.equal(result.users.length, 1);
  assert.equal(opts.length, 1);
  assert.equal(opts[0].o.signal, controller.signal);
  assert.equal(opts[0].o.executionId, 'exec-7');
  assert.equal(opts[0].o.actor, 'user');
  assert.equal(opts[0].o.allowMulti, false);
});

test('listUsers: 省略 opts 时仍可调用（向后兼容）', async () => {
  const manager = {
    query: async () => BATCH(Q(['User', 'Host', 'plugin', 'account_locked'], [['root', '%', 'mysql_native_password', 'N']])),
  } as any;
  const store = { getConnection: () => ({ id: 'm', name: 'm', engine: 'mysql', database: 'app' }) } as any;
  const result = await listUsers(store, manager, 'm');
  assert.equal(result.users.length, 1);
});

test('manageUser: 每条语句都透传 signal/executionId（SQL Server 两条）', async () => {
  const opts: any[] = [];
  const audits: any[] = [];
  const manager = {
    query: async (_id: string, sql: string, o: any) => { opts.push({ sql, o }); return BATCH(Q([], [])); },
  } as any;
  const store = { getConnection: () => ({ id: 's', name: 's', engine: 'sqlserver', database: 'app' }), addAudit: (a: any) => audits.push(a) } as any;
  const controller = new AbortController();
  const result = await manageUser(store, manager, 's', 'create', { name: 'app_user', password: 'secret123' }, { signal: controller.signal, executionId: 'exec-8' });
  assert.equal(result.sql.length, 2);
  assert.equal(opts.length, 2);
  for (const { o } of opts) {
    assert.equal(o.signal, controller.signal);
    assert.equal(o.executionId, 'exec-8');
    assert.equal(o.allowMulti, false);
    assert.equal(o.autoLimit, false);
    assert.equal(o.actor, 'user');
  }
  assert.equal(audits[0].status, 'ok');
  assert.equal(audits[0].tool, 'users.create');
});

test('manageUser: 中间语句失败时错误审计带已执行条数', async () => {
  const audits: any[] = [];
  let n = 0;
  const manager = { query: async () => { n += 1; if (n === 2) throw new Error('denied'); return BATCH(Q([], [])); } } as any;
  const store = { getConnection: () => ({ id: 's', name: 's', engine: 'sqlserver', database: 'app' }), addAudit: (a: any) => audits.push(a) } as any;
  await assert.rejects(manageUser(store, manager, 's', 'drop', { name: 'app_user' }), /denied/);
  assert.equal(audits[0].status, 'error');
  assert.equal(audits[0].meta.executedStatements, 1);
});
