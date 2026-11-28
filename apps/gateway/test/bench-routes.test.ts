import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import type { ConnectionConfig } from '@aidb/core';
import { createGateway } from '../src/server';
import { beginBenchRun, endBenchRun } from '../src/features/accuracyBench';
import { listenRandom } from './helpers';

/**
 * 评测接口的两条边界（docs/28 C4）：
 * 1) 同库互斥必须在「建运行记录」之前判定——否则被拒的那一轮会在历史里留下一条
 *    用户从没跑过的红行，而界面其实已经提示「评测进行中」。
 * 2) 题目与结果只在本地接口出入，不进审计正文：审计只允许题数与通过数。
 */

const home = mkdtempSync(join(tmpdir(), 'aidb-bench-route-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });

const TOKEN = 'bench-route-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'bench-route-secret',
  token: TOKEN,
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});
await listenRandom(gateway.server);
const base = `http://127.0.0.1:${(gateway.server.address() as AddressInfo).port}`;
const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };

after(async () => {
  await gateway.close();
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* Windows 上 SQLite 句柄释放有延迟 */
  }
});

async function api<T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}/api${path}`, { headers, ...init });
  const body = (await response.json().catch(() => ({}))) as T;
  return { status: response.status, body };
}

let demo: ConnectionConfig;
// scope 键与路由同一个算法：未显式传 database 时回落到连接自己的库
let scope = '';
const body = () => JSON.stringify({ connectionId: demo.id });

test('demo 连接就绪并清空评测区', async () => {
  const boot = await api<{ connections: ConnectionConfig[] }>('/bootstrap');
  demo = boot.body.connections.find((item) => item.engine === 'sqlite')!;
  assert.ok(demo, 'demo 连接存在');
  scope = `${demo.id}/${demo.database ?? ''}`;
  await api('/bench/reset', { method: 'POST', body: body() });
});

test('空题集不给跑，并明确指向导入/加题', async () => {
  const res = await api('/bench/run', { method: 'POST', body: body() });
  assert.equal(res.status, 400);
  assert.equal(res.body?.error?.code, 'BENCH_EMPTY');
  assert.match(String(res.body?.error?.message ?? ''), /题集为空/);
});

test('题集 JSON 语法错误返回 400 而不是 500', async () => {
  const res = await api('/bench/questions', { method: 'POST', body: JSON.stringify({ connectionId: demo.id, json: '[{"question":' }) });
  assert.equal(res.status, 400);
  assert.equal(res.body?.error?.code, 'INVALID_INPUT');
});

test('互斥拒绝不建运行记录：历史里不会出现没跑过的失败行', async () => {
  await api('/bench/questions', {
    method: 'POST',
    body: JSON.stringify({ connectionId: demo.id, questions: [{ id: 'q1', question: '订单总数' }] }),
  });
  // 直接在进程内占住同 scope 的锁，等价于「另一轮正在跑」，且不依赖模型速度。
  assert.equal(beginBenchRun(scope, 'busy-run'), undefined);
  try {
    const first = await api('/bench/run', { method: 'POST', body: body() });
    assert.equal(first.status, 409);
    assert.equal(first.body?.error?.code, 'BENCH_RUNNING');
    const second = await api('/bench/run', { method: 'POST', body: body() });
    assert.equal(second.status, 409);
    const runs = await api<{ runs: Array<{ id: string; status: string }> }>(`/bench/runs?connectionId=${demo.id}&limit=5`);
    assert.deepEqual(runs.body.runs ?? [], [], '被拒的运行不能落库');
  } finally {
    endBenchRun(scope, 'busy-run');
  }
});

test('解锁后可以开始运行；审计只记题数与通过数', async () => {
  const started = await api<{ run: { id: string } }>('/bench/run', { method: 'POST', body: body() });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const until = Date.now() + 120_000;
  let done = false;
  while (Date.now() < until) {
    const runs = await api<{ running?: string; runs: Array<{ id: string; status: string; summary?: { total: number } }> }>(
      `/bench/runs?connectionId=${demo.id}&limit=5`,
    );
    if (runs.body.runs.length && !runs.body.running) {
      done = true;
      assert.equal(runs.body.runs[0].summary?.total, 1);
      break;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(done, '评测应在超时前跑完');
  const audit = await api<{ entries: Array<{ tool?: string; sql?: string; meta?: Record<string, unknown> }> }>(
    `/audit?connectionId=${demo.id}&limit=200`,
  );
  const benchAudit = audit.body.entries.filter((entry) => entry.tool === 'bench_run');
  assert.ok(benchAudit.length, '评测运行应进审计');
  for (const entry of benchAudit) {
    assert.deepEqual(Object.keys(entry.meta ?? {}).sort(), ['passed', 'total'], '审计 meta 只能有题数与通过数');
    assert.ok(!entry.sql, '审计不记 SQL');
  }
});

test('重置把题集与历史一起清掉', async () => {
  const res = await api<{ questions: number; runs: number }>('/bench/reset', { method: 'POST', body: body() });
  assert.equal(res.status, 200);
  assert.equal(res.body.questions, 1);
  const questions = await api<{ questions: unknown[] }>(`/bench/questions?connectionId=${demo.id}`);
  assert.deepEqual(questions.body.questions, []);
  const runs = await api<{ runs: unknown[] }>(`/bench/runs?connectionId=${demo.id}`);
  assert.deepEqual(runs.body.runs, []);
});
