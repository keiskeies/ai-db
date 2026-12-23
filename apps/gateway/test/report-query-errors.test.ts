import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { resolvePeriod } from '@aidb/core';
import { createGateway } from '../src/server';
import { generateReport } from '../src/features/report';
import { CommandRunner } from '../src/commands/runner';

const home = mkdtempSync(join(tmpdir(), 'aidb-report-query-errors-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });

const shopPath = join(home, 'shop.sqlite');
const shop = new DatabaseSync(shopPath);
shop.exec(`
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    amount REAL,
    channel TEXT,
    created_at TEXT NOT NULL
  );
  INSERT INTO orders (id, amount, channel, created_at) VALUES
    (1, 100, '自然流量', '2026-09-05 10:00:00'),
    (2, 150, '广告', '2026-09-18 10:00:00'),
    (3, 120, '自然流量', '2026-10-05 10:00:00'),
    (4, 180, '广告', '2026-10-12 10:00:00'),
    (5, 220, '活动', '2026-10-20 10:00:00');
`);
shop.close();

const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'report-query-errors-secret',
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

const conn = gateway.store.createConnection({ name: 'Shop', engine: 'sqlite', database: shopPath });
const period = resolvePeriod({ period: { from: '2026-10-01', to: '2026-10-31' }, now: '2026-11-02' });

/** 用自定义 query 替换 manager.query，返回还原函数。 */
function patchQuery(query: (id: string, sql: string, opts: any, original: any) => Promise<any>): () => void {
  const original = gateway.manager.query.bind(gateway.manager);
  (gateway.manager as any).query = (id: string, sql: string, opts: any) => query(id, sql, opts, original);
  return () => { (gateway.manager as any).query = original; };
}

const reportInput = () => ({
  sources: [{ connectionId: conn.id }],
  topic: '10 月订单',
  resolvedPeriod: period,
});

test('查询失败要写进报告：qualityNotes/degraded/queryErrors 与概览提示都不再伪装成「没数据」', async () => {
  const restore = patchQuery(async () => {
    throw Object.assign(new Error('数据库被锁，请稍后重试'), { code: 'SQLITE_BUSY' });
  });
  try {
    const spec = await generateReport(gateway.store, gateway.manager, reportInput());
    const issues = (spec.meta as any).queryErrors as Array<{ stage: string; target?: string; code?: string; message: string }>;
    assert.ok(Array.isArray(issues) && issues.length > 0, 'queryErrors 必须非空');
    assert.ok(issues.every((issue) => issue.stage && issue.message.includes('数据库被锁')));
    assert.ok(issues.some((issue) => issue.stage === 'countRows' && issue.code === 'SQLITE_BUSY'), JSON.stringify(issues.slice(0, 3)));
    assert.ok(issues.some((issue) => issue.target === 'orders'), '失败项要带表名');
    assert.ok((spec.meta.qualityNotes ?? []).some((note) => note.includes('查询失败')), 'qualityNotes 要写明查询失败');
    assert.match(spec.meta.degraded ?? '', /查询失败/);
    const callout = spec.sections[0].blocks.find((block) => block.kind === 'callout');
    assert.ok(callout && callout.kind === 'callout');
    const calloutText = (callout as unknown as { text: string }).text;
    assert.match(calloutText, /项查询失败/);
    assert.doesNotMatch(calloutText, /没有识别出/);
    assert.match(spec.executive?.headline ?? '', /查询失败/);
    assert.doesNotMatch(spec.executive?.headline ?? '', /未识别出/);
    assert.ok((spec.executive?.risks ?? []).some((risk) => risk.includes('查询失败')), '摘要风险里要写明统计不完整');
    // 失败也不能把「未识别出事实表」的话再泼给读者：-- 用 overall 判断
    const allText = JSON.stringify(spec);
    assert.equal(allText.includes('没有识别出「带业务时间列的事实表」'), false);
  } finally {
    restore();
  }
});

test('查询都成功时报告不带 queryErrors / 降级提示', async () => {
  const spec = await generateReport(gateway.store, gateway.manager, reportInput());
  assert.equal((spec.meta as any).queryErrors, undefined);
  assert.equal(spec.meta.degraded, undefined);
  assert.equal((spec.meta.qualityNotes ?? []).some((note) => note.includes('查询失败')), false);
  assert.ok(spec.executive?.headline);
  assert.match(spec.executive?.headline ?? '', /订单量/);
});

test('cancel signal 与 settings.queryTimeoutMs 贯通 schema / countRows / 业务查询', async () => {
  const controller = new AbortController();
  const schemaOpts: any[] = [];
  const queryOpts: any[] = [];
  const originalSchema = gateway.manager.schema.bind(gateway.manager);
  (gateway.manager as any).schema = (id: string, db?: string, refresh?: boolean, ttl?: number, opts?: any) => {
    schemaOpts.push(opts);
    return originalSchema(id, db, refresh, ttl, opts);
  };
  const restoreQuery = patchQuery(async (id, sql, opts, original) => {
    queryOpts.push(opts);
    return original(id, sql, opts);
  });
  try {
    const spec = await generateReport(gateway.store, gateway.manager, reportInput(), controller.signal);
    const expectedTimeout = gateway.store.getSettings().queryTimeoutMs;
    assert.ok(expectedTimeout > 0);
    assert.ok(schemaOpts.length > 0 && schemaOpts.every((opts) => opts?.signal === controller.signal && opts?.timeoutMs === expectedTimeout), JSON.stringify(schemaOpts));
    assert.ok(queryOpts.length > 0, '至少发生过一次查询');
    assert.ok(queryOpts.every((opts) => opts?.signal === controller.signal && opts?.timeoutMs === expectedTimeout), JSON.stringify(queryOpts.slice(0, 3)));
    assert.equal((spec.meta as any).queryErrors, undefined);
  } finally {
    (gateway.manager as any).schema = originalSchema;
    restoreQuery();
  }
});

test('已取消的 signal 会让 generateReport 以 ABORTED 结束而不是慢慢跑完', async () => {
  const controller = new AbortController();
  let queries = 0;
  const restore = patchQuery(async (id, sql, opts, original) => { queries += 1; return original(id, sql, opts); });
  try {
    controller.abort();
    await assert.rejects(
      generateReport(gateway.store, gateway.manager, reportInput(), controller.signal),
      (err: any) => err?.code === 'ABORTED',
    );
    assert.equal(queries, 0, '预取消时不能发任何查询');
  } finally {
    restore();
  }
});

test('runner：查询不完整时终态 failed、artifact error，但 partial report 仍落盘可读', async () => {
  const restore = patchQuery(async () => {
    throw Object.assign(new Error('查询超时'), { code: 'QUERY_TIMEOUT' });
  });
  try {
    const exportDir = join(home, 'exports-incomplete');
    mkdirSync(exportDir, { recursive: true });
    const runner = new CommandRunner(gateway.store, gateway.manager, undefined, undefined, exportDir);
    const run = runner.start('report', { sources: [{ connectionId: conn.id }], topic: '查询失败报告', format: 'screen' });
    const finished = await runner.waitForRun(run.id, 60000);
    assert.equal(finished?.status, 'failed', `期望 failed，实际 ${finished?.status}`);
    assert.match(finished?.error?.message ?? '', /报告统计不完整/);
    const stored = gateway.store.getArtifactRun(run.id);
    assert.equal(stored?.status, 'failed');
    const partial = stored?.result as any;
    assert.equal(partial?.version, 1, '失败的 run 仍应保留 partial report 供阅读');
    assert.ok(Array.isArray(partial?.sections) && partial.sections.length > 0);
    assert.ok(Array.isArray((stored?.result as any)?.meta?.queryErrors));
    assert.ok(gateway.store.getArtifact(stored!.artifactId)?.status === 'error');
    const events = runner.events(run.id);
    assert.ok(events.some((event) => event.type === 'step_failed'));
    assert.equal(events.some((event) => event.type === 'step_succeeded'), false);
    assert.equal(events.some((event) => event.type === 'artifact_ready'), false);
    const audits = gateway.store.listAudit({ limit: 1000 }).filter((entry) => entry.tool === 'command.report' && (entry.meta as any)?.runId === run.id);
    assert.ok(audits.some((entry) => entry.status === 'error' && (entry.meta as any).queryErrors > 0), JSON.stringify(audits));
    assert.deepEqual(readdirSync(exportDir), [], '失败时不应导出文件');
  } finally {
    restore();
  }
});

test('runner：生成中取消立即结束为 canceled，不写 partial result', async () => {
  let queryStarted!: () => void;
  const started = new Promise<void>((resolve) => { queryStarted = resolve; });
  const restore = patchQuery(async (id, sql, opts) => {
    queryStarted();
    return new Promise((_resolve, reject) => {
      const signal: AbortSignal | undefined = opts?.signal;
      if (!signal) return reject(new Error('缺少 signal'));
      if (signal.aborted) return reject(new Error('aborted'));
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  try {
    const runner = new CommandRunner(gateway.store, gateway.manager);
    const run = runner.start('report', { sources: [{ connectionId: conn.id }], topic: '取消报告', format: 'screen' });
    await started;
    const t0 = Date.now();
    assert.equal(runner.cancel(run.id), true);
    await runner.waitForExecution(run.id);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `取消后应立即结束，实际 ${elapsed}ms`);
    const finished = runner.get(run.id);
    assert.equal(finished?.status, 'canceled');
    assert.equal(gateway.store.getArtifactRun(run.id)?.status, 'canceled');
    assert.equal(gateway.store.getArtifactRun(run.id)?.result, null);
    assert.equal(runner.events(run.id).some((event) => event.type === 'step_succeeded'), false);
  } finally {
    restore();
  }
});
