import test from 'node:test';
import assert from 'node:assert/strict';
import { JobScheduler } from '../src/scheduler';
import type { ConnectionManager } from '../src/manager';
import type { Store } from '../src/store';
import type { GatewayConfig } from '../src/config';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function fixture(job: Record<string, unknown>) {
  const marks: Array<{ status: string; error?: string }> = [];
  const audits: Array<{ status: string; risk?: string }> = [];
  const store = {
    getJob: () => job,
    listJobs: () => [],
    markJobRun: (_id: string, status: string, error?: string) => marks.push({ status, error }),
    addAudit: (entry: { status: string; risk?: string }) => audits.push(entry),
    getSettings: () => ({ defaultLimit: 100, autoLimit: true, queryTimeoutMs: 30_000 }),
  } as unknown as Store;
  const canceled: string[] = [];
  const released: string[] = [];
  const manager = {
    cancelExecution: (id: string) => canceled.push(id),
    releaseExecution: (id: string) => released.push(id),
  } as unknown as ConnectionManager;
  return { store, manager, marks, audits, canceled, released };
}

test('外部 signal 取消：传播到任务信号并取消底层执行，迟到成功不能覆盖失败', async () => {
  const pending = deferred<any>();
  let options: any;
  const base = fixture({ id: 'job-ext', name: '外部取消', type: 'query', connectionId: 'sqlite-1', sql: 'UPDATE t SET a = 1', enabled: true });
  (base.manager as any).query = (_connectionId: string, _sql: string, opts: any) => {
    options = opts;
    return pending.promise;
  };
  const scheduler = new JobScheduler(base.store, base.manager, {} as GatewayConfig);
  const controller = new AbortController();
  let settled = false;
  const running = scheduler.runJob('job-ext', { signal: controller.signal }).then((result) => {
    settled = true;
    return result;
  });
  await flush();
  assert.equal(options.signal.aborted, false);
  controller.abort();
  await flush();

  assert.equal(settled, false, '外部取消不能早于底层查询真正结算');
  assert.equal(options.signal.aborted, true, '外部 abort 必须传播到任务内 signal');
  assert.deepEqual(base.canceled, [options.executionId], '取消要通知 manager 取消当前执行');
  assert.equal(scheduler.isRunning('job-ext'), true);
  assert.deepEqual(base.marks.map((mark) => mark.status), ['running']);
  await assert.rejects(() => scheduler.runJob('job-ext'), /正在运行/);

  pending.resolve({ sets: [{ rowCount: 1 }] });
  const result = await running;
  assert.equal(result.ok, false);
  assert.equal(scheduler.isRunning('job-ext'), false);
  assert.deepEqual(base.marks.map((mark) => mark.status), ['running', 'error']);
  assert.equal(base.audits.length, 1);
  assert.equal(base.audits[0].status, 'error');
  assert.equal(base.audits[0].risk, 'write', '失败审计不能降级成 read');
  assert.deepEqual(base.released, [options.executionId]);
});

test('已 aborted 的 signal 立即生效：不再启动底层查询', async () => {
  let queried = 0;
  const base = fixture({ id: 'job-pre', name: '已取消', type: 'query', connectionId: 'sqlite-1', sql: 'SELECT 1', enabled: true });
  (base.manager as any).query = async () => { queried += 1; return { sets: [] }; };
  const scheduler = new JobScheduler(base.store, base.manager, {} as GatewayConfig);
  const controller = new AbortController();
  controller.abort();
  const result = await scheduler.runJob('job-pre', { signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(queried, 0, '已经开始取消的任务不能在 await 前抢跑');
  assert.equal(scheduler.isRunning('job-pre'), false);
  assert.deepEqual(base.marks.map((mark) => mark.status), ['running', 'error']);
  assert.equal(base.audits[0].risk, 'write');
  assert.equal(base.released.length, 1);
});

test('tick 对非法 intervalSeconds 兜底：NaN/缺失不会每个 tick 都触发', async () => {
  const recent = new Date(Date.now() - 10_000).toISOString();
  const jobs = [
    { id: 'nan', name: 'NaN', type: 'query', connectionId: 'c', sql: 'SELECT 1', enabled: true, intervalSeconds: Number.NaN, lastRunAt: recent },
    { id: 'missing', name: '缺', type: 'query', connectionId: 'c', sql: 'SELECT 1', enabled: true, lastRunAt: recent },
    { id: 'tiny', name: '过小', type: 'query', connectionId: 'c', sql: 'SELECT 1', enabled: true, intervalSeconds: 5, lastRunAt: recent },
  ];
  const store = {
    getSettings: () => ({ defaultLimit: 100, autoLimit: true, queryTimeoutMs: 30_000 }),
    getJob: () => undefined,
    listJobs: () => jobs,
    markJobRun: () => undefined,
    addAudit: () => undefined,
  } as unknown as Store;
  const scheduler = new JobScheduler(store, {} as ConnectionManager, {} as GatewayConfig);
  const started: string[] = [];
  (scheduler as any).runJob = async (id: string) => { started.push(id); return { ok: true, message: '' }; };
  await scheduler.tick();
  assert.deepEqual(started, [], 'NaN/缺失/小于 30 秒的间隔不能立即触发');
  jobs.push({ id: 'ok', name: '正常', type: 'query', connectionId: 'c', sql: 'SELECT 1', enabled: true, intervalSeconds: 60, lastRunAt: new Date(Date.now() - 120_000).toISOString() } as any);
  await scheduler.tick();
  assert.deepEqual(started, ['ok']);
});

test('失败审计 risk 恒为 write（pipeline 任务）', async () => {
  const base = fixture({ id: 'job-p', name: '流水线', type: 'pipeline', connectionId: 'sqlite-1', enabled: true, payload: { pipelineIds: ['p1'] } });
  const scheduler = new JobScheduler(base.store, base.manager, {} as GatewayConfig);
  scheduler.setPipelineRunner(async () => ({ ok: 0, failed: 1, message: '1 条失败' }));
  const result = await scheduler.runJob('job-p');
  assert.equal(result.ok, false);
  assert.equal(base.audits.length, 1);
  assert.equal(base.audits[0].status, 'error');
  assert.equal(base.audits[0].risk, 'write');
});