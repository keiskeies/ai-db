import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store';

/**
 * 自动化任务的写入不变量：store 是最后一道闸，不能再用 Math.max 钳制间隔、用 Boolean() 糊弄 enabled。
 * 这些校验必须在绕过 HTTP（直接调 store）时同样成立。
 */
const home = mkdtempSync(join(tmpdir(), 'aidb-jobs-store-'));
const store = new Store(join(home, 'aidb.db'), 'jobs-store-secret');

test.after(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const conn = store.createConnection({ name: 'job-store', engine: 'sqlite', file: ':memory:' } as any);

function businessError(fn: () => unknown): any {
  try {
    fn();
  } catch (error) {
    return error as any;
  }
  assert.fail('应当抛出业务错误');
}

function queryJob(extra: Record<string, unknown> = {}) {
  return store.createJob({ name: '查询任务', connectionId: conn.id, type: 'query', sql: 'SELECT 1', intervalSeconds: 60, ...extra } as any);
}

function makePipeline(name = '测试流水线') {
  return store.createPipeline({ name, spec: { version: 1, steps: [{ id: 'pull', type: 'db.query', with: { connectionId: conn.id, sql: 'SELECT 1' } }] } });
}

test('createJob：合法 pipeline 任务可创建（未传 enabled 默认启用）', () => {
  const flow = makePipeline();
  const job = store.createJob({ name: '夜间数据流', connectionId: conn.id, type: 'pipeline', payload: { pipelineIds: [flow.id] }, intervalSeconds: 3600 });
  assert.equal(job.type, 'pipeline');
  assert.deepEqual(job.payload, { pipelineIds: [flow.id] });
  assert.equal(job.enabled, true);
  assert.equal(job.intervalSeconds, 3600);
});

test('createJob：pipeline 载荷的 id 必须存在；去空白去重后保存', () => {
  const flow = makePipeline('去重流水线');
  const missing = businessError(() => store.createJob({ name: '未知流水线', connectionId: conn.id, type: 'pipeline', payload: { pipelineIds: ['missing-flow-id'] }, intervalSeconds: 60 }));
  assert.equal(missing.status, 400);
  assert.equal(missing.field, 'payload');
  assert.match(missing.message, /不存在/);
  assert.equal(store.listJobs().some((job) => job.name === '未知流水线'), false);

  const job = store.createJob({ name: '规范化', connectionId: conn.id, type: 'pipeline', payload: { pipelineIds: [' ' + flow.id + ' ', flow.id] }, intervalSeconds: 60 });
  assert.deepEqual(job.payload, { pipelineIds: [flow.id] });
});

test('createJob：intervalSeconds 过小直接 400，不再静默钳制成 30', () => {
  const error = businessError(() => queryJob({ intervalSeconds: 5 }));
  assert.equal(error.status, 400);
  assert.equal(error.code, 'INVALID_INPUT');
  assert.equal(error.field, 'intervalSeconds');
  assert.match(error.message, /不能小于 30/);
  assert.equal(store.listJobs().some((job) => job.intervalSeconds === 5), false);
});

test('createJob：intervalSeconds 为 NaN / Infinity / 非数字时 400', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '60', null]) {
    const error = businessError(() => queryJob({ intervalSeconds: bad as any }));
    assert.equal(error.status, 400, String(bad));
    assert.equal(error.field, 'intervalSeconds');
  }
});

test('createJob：enabled 必须是布尔值（"false" 不能被当成 true）', () => {
  const error = businessError(() => queryJob({ enabled: 'false' as any }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'enabled');
});

test('createJob：pipeline 缺 payload / pipelineIds 为空时 400 payload', () => {
  for (const payload of [undefined, {}, { pipelineIds: [] }, { pipelineIds: [''] }]) {
    const error = businessError(() => store.createJob({ name: '坏数据流', connectionId: conn.id, type: 'pipeline', payload: payload as any, intervalSeconds: 60 }));
    assert.equal(error.status, 400, JSON.stringify(payload));
    assert.equal(error.field, 'payload');
    assert.match(error.message, /至少要选一条流水线/);
  }
});

test('createJob：query 缺 SQL 时 400 sql；backup 不要求 SQL', () => {
  const error = businessError(() => store.createJob({ name: '空查询', connectionId: conn.id, type: 'query', sql: '   ', intervalSeconds: 60 }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'sql');
  assert.equal(error.message, 'SQL必填');

  const backup = store.createJob({ name: '备份', connectionId: conn.id, type: 'backup', intervalSeconds: 60 });
  assert.equal(backup.type, 'backup');
  assert.equal(backup.sql, undefined);
});

test('updateJob：只改 name 时沿用 current 其余字段', () => {
  const job = queryJob({ name: '原名', intervalSeconds: 120 });
  const updated = store.updateJob(job.id, { name: '新名' });
  assert.equal(updated.name, '新名');
  assert.equal(updated.sql, 'SELECT 1');
  assert.equal(updated.type, 'query');
  assert.equal(updated.intervalSeconds, 120);
  assert.equal(updated.enabled, true);
});

test('updateJob：不存在时仍抛普通 Error（任务不存在）', () => {
  assert.throws(() => store.updateJob('missing-id', { name: 'x' }), /任务不存在/);
});

test('updateJob：intervalSeconds 过小不再钳制，直接 400；合法值生效', () => {
  const job = queryJob({ intervalSeconds: 120 });
  const error = businessError(() => store.updateJob(job.id, { intervalSeconds: 5 }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'intervalSeconds');
  assert.equal(store.getJob(job.id)!.intervalSeconds, 120, '失败后不应留下部分更新');
  assert.equal(store.updateJob(job.id, { intervalSeconds: 90 }).intervalSeconds, 90);
});

test('updateJob：enabled 非布尔时 400 且不落库', () => {
  const job = queryJob();
  const error = businessError(() => store.updateJob(job.id, { enabled: 'false' as any }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'enabled');
  assert.equal(store.getJob(job.id)!.enabled, true);
  assert.equal(store.updateJob(job.id, { enabled: false }).enabled, false);
});

test('updateJob：query → pipeline 缺 payload 时 400；补合法 payload 后成功且旧 sql 被清掉', () => {
  const flow = makePipeline();
  const job = queryJob();
  const bad = businessError(() => store.updateJob(job.id, { type: 'pipeline' }));
  assert.equal(bad.status, 400);
  assert.equal(bad.field, 'payload');
  assert.equal(store.getJob(job.id)!.type, 'query', '失败后不应留下部分更新');
  const ok = store.updateJob(job.id, { type: 'pipeline', payload: { pipelineIds: [flow.id] } });
  assert.equal(ok.type, 'pipeline');
  assert.deepEqual(ok.payload, { pipelineIds: [flow.id] });
  assert.equal(ok.sql, undefined, '切成数据流后不应保留旧查询 SQL');

  // 旧 sql 不会悄悄复活：切回 query 必须显式带上新 sql
  const back = businessError(() => store.updateJob(job.id, { type: 'query' }));
  assert.equal(back.status, 400);
  assert.equal(back.field, 'sql');
  const requery = store.updateJob(job.id, { type: 'query', sql: 'SELECT 2' });
  assert.equal(requery.type, 'query');
  assert.equal(requery.sql, 'SELECT 2');
  assert.equal(requery.payload, undefined, '切成查询后不应保留流水线载荷');
});

test('updateJob：pipeline 的 pipelineIds 必须指向已存在的流水线', () => {
  const flow = makePipeline();
  const job = store.createJob({ name: '数据流', connectionId: conn.id, type: 'pipeline', payload: { pipelineIds: [flow.id] }, intervalSeconds: 60 });
  const error = businessError(() => store.updateJob(job.id, { payload: { pipelineIds: ['missing-flow-id'] } }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'payload');
  assert.match(error.message, /不存在/);
  assert.deepEqual(store.getJob(job.id)!.payload, { pipelineIds: [flow.id] }, '失败后保留原载荷');
  const ok = store.updateJob(job.id, { payload: { pipelineIds: [flow.id, flow.id] } });
  assert.deepEqual(ok.payload, { pipelineIds: [flow.id] });
});

test('updateJob：显式 null 不能被当成「未提供」；pipeline 的 payload 清空直接 400 且不落库', () => {
  const flow = makePipeline();
  const job = store.createJob({ name: '数据流', connectionId: conn.id, type: 'pipeline', payload: { pipelineIds: [flow.id] }, intervalSeconds: 60 });
  const error = businessError(() => store.updateJob(job.id, { payload: null as any }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'payload');
  assert.deepEqual(store.getJob(job.id)!.payload, { pipelineIds: [flow.id] }, '清空失败后保留原载荷');
});

test('updateJob：非法 type 400', () => {
  const job = queryJob();
  const error = businessError(() => store.updateJob(job.id, { type: 'cron' as any }));
  assert.equal(error.status, 400);
  assert.equal(error.field, 'type');
});
