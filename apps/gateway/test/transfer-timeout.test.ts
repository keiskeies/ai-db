import test from 'node:test';
import assert from 'node:assert/strict';
import type { TableInfo } from '@aidb/core';
import {
  TRANSFER_BATCH_TIMEOUT_MS,
  TRANSFER_MAX_LIMIT,
  TRANSFER_READ_TIMEOUT_MS,
  TRANSFER_STATEMENT_TIMEOUT_MS,
  TransferAbortedError,
  transferData,
  type TransferEvent,
} from '../src/features/transfer';

// docs/38 T1/T5/T13/T15 的网关侧行为测试：全部走假 manager/store（仿 transfer-reconcile-compare
// 的 harness），不触碰真实驱动。源端 rawDriver 无 iterateRows，强制非流式整读路径。

interface Call {
  kind: 'query' | 'runParams' | 'begin' | 'commit' | 'rollback';
  id: string;
  sql?: string;
  timeoutMs?: unknown;
  signal?: unknown;
  executionId?: unknown;
  sessionId?: string;
}

interface HarnessOptions {
  sourceTables?: TableInfo[];
  targetTables?: TableInfo[];
  sourceRows?: (table: string) => { rows: unknown[][]; truncated?: boolean };
  sourceFail?: (table: string) => unknown;
  onTargetWrite?: (sql: string) => void;
}

function table(name: string, autoIncrement = false): TableInfo {
  return {
    name,
    type: 'table',
    columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: autoIncrement, autoIncrement }],
    indexes: [],
    foreignKeys: [],
  };
}

function harness(opts: HarnessOptions = {}) {
  const sourceTables = opts.sourceTables ?? [table('t1')];
  const targetTables = opts.targetTables ?? sourceTables.map((item) => table(item.name));
  const sourceNames = sourceTables.map((item) => item.name);
  const calls: Call[] = [];
  const events: TransferEvent[] = [];
  const store = {
    getConnection: (id: string) => ({
      id,
      name: id,
      engine: id === 'source' ? 'sqlite' : 'sqlserver',
      database: id,
      readonly: false,
    }),
    addHistory: () => undefined,
  };
  const tx = { begin: 0, commit: 0, rollback: 0 };
  const targetDriver = {
    beginTransaction: async () => undefined,
    runInTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
  };
  const manager = {
    schema: async (id: string) => [{ name: 'dbo', tables: id === 'source' ? sourceTables : targetTables }],
    rawDriver: async (id: string) => (id === 'source' ? {} : targetDriver),
    query: async (id: string, sql: string, options: any) => {
      calls.push({ kind: 'query', id, sql, timeoutMs: options.timeoutMs, signal: options.signal, executionId: options.executionId, sessionId: options.sessionId });
      if (id === 'source') {
        const name = sourceNames.find((item) => sql.includes(item)) ?? '';
        const fail = opts.sourceFail?.(name);
        if (fail) throw fail;
        const spec = opts.sourceRows?.(name) ?? { rows: [[1]] };
        return { sets: [{ columns: [{ name: 'id' }], rows: spec.rows, rowCount: spec.rows.length, truncated: spec.truncated }], messages: [], durationMs: 0 };
      }
      return { sets: [], messages: [], durationMs: 0 };
    },
    runParams: async (id: string, sql: string, _params: unknown[], options: any) => {
      calls.push({ kind: 'runParams', id, sql, timeoutMs: options.timeoutMs, signal: options.signal, executionId: options.executionId, sessionId: options.sessionId });
      opts.onTargetWrite?.(sql);
      return { columns: [], rows: [], rowCount: 0, affected: 0, durationMs: 0 };
    },
    beginTransaction: async (sessionId: string, _id: string, options: any) => {
      tx.begin += 1;
      calls.push({ kind: 'begin', id: 'target', sessionId, timeoutMs: options?.timeoutMs });
      return { sessionId, database: 'target' };
    },
    commitTransaction: async () => { tx.commit += 1; },
    rollbackTransaction: async () => { tx.rollback += 1; },
  };
  const run = (extra: Record<string, unknown> = {}) => transferData(store as any, manager as any, {
    sourceId: 'source',
    targetId: 'target',
    mode: 'append',
    executionId: 'exec-1',
    onEvent: (event: TransferEvent) => { events.push(event); },
    ...extra,
  } as any);
  return { calls, events, tx, run };
}

test('T1: 每条传输语句带上正确的 timeoutMs 与 executionId', async () => {
  // t1 走建表+身份列路径（CREATE/ON/OFF），t2 已存在走 replace DELETE 路径。
  const h = harness({
    sourceTables: [table('t1', true), table('t2')],
    targetTables: [table('t2')],
    sourceRows: () => ({ rows: [[1], [2]] }),
  });
  const result = await h.run({ mode: 'replace' });
  assert.deepEqual(result.results.map((item) => item.status), ['ok', 'ok']);
  const find = (re: RegExp) => h.calls.find((call) => call.sql !== undefined && re.test(call.sql!));
  const sourceReads = h.calls.filter((call) => call.id === 'source');
  const create = find(/^CREATE TABLE/i);
  const del = find(/^DELETE FROM/i);
  const on = find(/^SET IDENTITY_INSERT .+ ON$/i);
  const off = find(/^SET IDENTITY_INSERT .+ OFF$/i);
  const writes = h.calls.filter((call) => call.kind === 'runParams');
  const begins = h.calls.filter((call) => call.kind === 'begin');
  assert.equal(sourceReads.length, 2);
  assert.ok(create && del && on && off && writes.length && begins.length);
  for (const call of sourceReads) {
    assert.equal(call.timeoutMs, TRANSFER_READ_TIMEOUT_MS);
    assert.equal(call.executionId, 'exec-1');
  }
  assert.equal(create.timeoutMs, TRANSFER_STATEMENT_TIMEOUT_MS);
  assert.equal(del.timeoutMs, TRANSFER_STATEMENT_TIMEOUT_MS);
  assert.equal(on.timeoutMs, TRANSFER_STATEMENT_TIMEOUT_MS);
  assert.equal(off.timeoutMs, TRANSFER_STATEMENT_TIMEOUT_MS);
  for (const call of [...writes, ...begins]) assert.equal(call.timeoutMs, TRANSFER_BATCH_TIMEOUT_MS);
  // 执行期语句都要带 executionId 供取消点名（T14 接线）；唯一例外是 finally 的 OFF 清理。
  for (const call of [...writes, create, del, on]) assert.equal(call.executionId, 'exec-1');
  assert.equal(off.executionId, undefined, 'OFF 清理不能带 executionId，否则 manager 执行前就拒绝');
  assert.equal(off.signal, undefined, 'OFF 清理不能继承 signal');
  // 目标侧执行语句不允许出现 undefined 超时（会被 30s 兜底腰斩）。
  for (const call of h.calls.filter((item) => item.id === 'target' && (item.kind === 'query' || item.kind === 'runParams' || item.kind === 'begin'))) {
    assert.equal(typeof call.timeoutMs, 'number', `${call.kind} ${call.sql ?? ''} 缺 timeoutMs`);
  }
});

test('T6: 显式 limit 越界抛 LIMIT_OUT_OF_RANGE，不再静默夹逼', async () => {
  const h = harness();
  await assert.rejects(h.run({ limit: TRANSFER_MAX_LIMIT + 1 }), (err: any) => err?.code === 'LIMIT_OUT_OF_RANGE' && err?.status === 400);
  assert.equal(h.events.length, 0, '拒绝必须发生在 start 事件之前');
  const h2 = harness();
  const result = await h2.run();
  assert.equal(result.results[0].status, 'ok');
});

test('T5: 源端行数闸 → ok + truncatedBy=rows + truncatedTables 汇总', async () => {
  const h = harness({ sourceRows: () => ({ rows: [[1], [2]], truncated: true }) });
  const result = await h.run({ limit: 2 });
  assert.equal(result.results[0].status, 'ok');
  assert.equal(result.results[0].truncatedBy, 'rows');
  assert.equal(result.truncatedTables, 1);
  const readDone = h.events.find((event) => event.type === 'phase-done' && event.phase === 'read');
  assert.equal((readDone as any).limitReached, true);
  assert.equal((readDone as any).truncatedBy, 'rows');
  const tableDone = h.events.find((event) => event.type === 'table-done');
  assert.equal((tableDone as any).truncatedBy, 'rows');
});

test('T5: 字节闸截断（行数未满）显性失败 TRANSFER_SOURCE_TRUNCATED', async () => {
  const h = harness({ sourceRows: () => ({ rows: [[1]], truncated: true }) });
  const result = await h.run();
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].code, 'TRANSFER_SOURCE_TRUNCATED');
  assert.equal(result.results[0].truncatedBy, 'bytes');
  assert.match(result.results[0].error ?? '', /源表超过单次整读上限/);
  assert.equal(result.truncatedTables, 1, 'bytes 截断同样是截断，计入汇总');
  // 数据不完整绝不能写目标：整条路径只允许出现源查询，不允许任何目标语句。
  assert.deepEqual(h.calls.filter((call) => call.id === 'target'), []);
});

test('T15: 连接族错误 3 连击后剩余表置 skipped，不再逐表硬试', async () => {
  const names = ['t1', 't2', 't3', 't4', 't5', 't6'];
  const h = harness({
    sourceTables: names.map((name) => table(name)),
    sourceFail: (name) => (names.indexOf(name) < 3 ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : undefined),
  });
  const result = await h.run();
  assert.deepEqual(result.results.slice(0, 3).map((item) => [item.status, item.code]), [['error', 'ECONNRESET'], ['error', 'ECONNRESET'], ['error', 'ECONNRESET']]);
  for (const item of result.results.slice(3)) {
    assert.equal(item.status, 'skipped');
    assert.equal(item.code, 'CIRCUIT_SKIPPED');
    assert.match(item.error ?? '', /跳过剩余/);
  }
  assert.equal(result.results.length, 6);
  // 熔断后不再生成任何新表事件，也不再发起源查询。
  for (const name of ['t4', 't5', 't6']) {
    assert.equal(h.events.some((event) => event.type === 'table-start' && event.table === name), false);
    assert.equal(h.calls.some((call) => call.id === 'source' && call.sql?.includes(name)), false);
  }
});

test('T15: 非连接族错误清零熔断计数', async () => {
  const names = ['t1', 't2', 't3', 't4'];
  const h = harness({
    sourceTables: names.map((name) => table(name)),
    sourceFail: (name) => {
      const index = names.indexOf(name);
      if (index === 0 || index >= 2) return Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      if (name === 't2') return new Error('普通业务错误');
      return undefined;
    },
  });
  const result = await h.run();
  assert.deepEqual(result.results.map((item) => item.status), ['error', 'error', 'error', 'error']);
  assert.equal(result.results.every((item) => item.code !== 'CIRCUIT_SKIPPED'), true);
});

test('T13: 取消时先广播 cancelling 再回滚，最终 reject TransferAbortedError', async () => {
  let aborted = false;
  const h = harness({
    sourceTables: [table('t1'), table('t2')],
    // t1 完整提交；t2 写入时用户按下取消。
    onTargetWrite: (sql) => { if (sql.includes('t2')) aborted = true; },
  });
  await assert.rejects(h.run({ mode: 'replace', shouldAbort: () => aborted }), (err: unknown) => err instanceof TransferAbortedError);
  const cancelling = h.events.filter((event) => event.type === 'cancelling');
  assert.equal(cancelling.length, 1, 'cancelling 每张表至多一次');
  assert.equal((cancelling[0] as any).table, 't2');
  assert.equal(h.tx.rollback, 1, '取消路径必须回滚当前表事务');
  assert.equal(h.tx.commit, 1, 't1 的提交不受 t2 取消影响');
  const cancellingIndex = h.events.findIndex((event) => event.type === 'cancelling');
  const errorIndex = h.events.findIndex((event) => event.type === 'table-error');
  assert.ok(cancellingIndex >= 0 && (errorIndex === -1 || cancellingIndex < errorIndex), 'UI 要先看到「正在取消」');
});
