import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import type { ConnectionConfig } from '@aidb/core';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';
import { resolveExportDownloadPath } from '../src/routes/query';

const home = mkdtempSync(join(tmpdir(), 'aidb-data-audit-'));
const exportDir = join(home, 'exports');
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const TOKEN = 'data-audit-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'data-audit-secret',
  token: TOKEN,
  demoDir: join(home, 'demo'),
  exportDir,
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  attachmentDir: join(home, 'attachments'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});
await listenRandom(gateway.server);
const port = (gateway.server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;
const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
after(async () => {
  await gateway.close();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 句柄释放延迟 */ }
});

async function api<T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T; text: string }> {
  const response = await fetch(`${base}/api${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await response.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body, text };
}

const dbFile = join(home, 'demo', 'data-audit.sqlite');
const scratch = new DatabaseSync(dbFile);
scratch.exec('CREATE TABLE da_rows (id INTEGER PRIMARY KEY, label TEXT, n INTEGER)');
for (let i = 1; i <= 10; i += 1) scratch.exec(`INSERT INTO da_rows (id, label, n) VALUES (${i}, '${i % 2 ? 'odd' : 'even'}', ${i * 10})`);
// SQLite 允许非 INTEGER 主键为 NULL：ORDER BY code ASC 时 NULL 排最前。
scratch.exec('CREATE TABLE da_null_pk (code TEXT PRIMARY KEY, label TEXT)');
scratch.exec("INSERT INTO da_null_pk (code, label) VALUES (NULL, 'n'), ('a', 'a'), ('b', 'b'), ('c', 'c')");
scratch.exec('CREATE TABLE da_dup (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
const wideCols = Array.from({ length: 200 }, (_, i) => `c${i + 1} TEXT`).join(', ');
scratch.exec(`CREATE TABLE da_wide (id INTEGER PRIMARY KEY, ${wideCols})`);
scratch.close();

let conn: ConnectionConfig;

test('准备可写 SQLite 连接', async () => {
  const created = await api<{ connection: ConnectionConfig }>('/connections', {
    method: 'POST',
    body: JSON.stringify({ name: '数据路由审计', engine: 'sqlite', database: dbFile }),
  });
  assert.equal(created.status, 201, created.text);
  conn = created.body.connection;
});

test('P3-6 resolveExportDownloadPath：目录内放行、越界/符号链接 403、缺失 404', () => {
  const inside = join(exportDir, 'inside.txt');
  writeFileSync(inside, 'inside-content', 'utf8');
  const outside = join(home, 'secret.txt');
  writeFileSync(outside, 'secret', 'utf8');
  const ok = resolveExportDownloadPath(exportDir, inside);
  assert.equal(ok.ok, true);
  const escape = resolveExportDownloadPath(exportDir, join(exportDir, '..', 'secret.txt'));
  assert.equal(escape.ok, false);
  assert.equal(escape.status, 403);
  const missing = resolveExportDownloadPath(exportDir, join(exportDir, 'nope.txt'));
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  const link = join(exportDir, 'link-secret.txt');
  try {
    symlinkSync(outside, link, 'file');
  } catch (err: any) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOSYS') return; // Windows 无权限时跳过
    throw err;
  }
  const linked = resolveExportDownloadPath(exportDir, link);
  assert.equal(linked.ok, false);
  assert.equal(linked.status, 403, '符号链接指向目录外必须拒绝');
});

test('P3-6 HTTP 下载：目录内 200，越界 403', async () => {
  const inside = join(exportDir, 'inside.txt');
  const ok = await api(`/export/file?path=${encodeURIComponent(inside)}`);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.text, 'inside-content');
  const outside = await api(`/export/file?path=${encodeURIComponent(join(home, 'secret.txt'))}`);
  assert.equal(outside.status, 403);
  assert.equal(outside.body.error.code, 'FORBIDDEN_PATH');
});

test('P3-5 未知排序列返回 400 UNKNOWN_COLUMN，合法列仍可排序', async () => {
  const bad = await api(`/data?connectionId=${conn.id}&table=da_rows&orderBy=no_such_col`);
  assert.equal(bad.status, 400, bad.text);
  assert.equal(bad.body.error.code, 'UNKNOWN_COLUMN');
  const good = await api(`/data?connectionId=${conn.id}&table=da_rows&limit=3&orderBy=n&orderDir=desc`);
  assert.equal(good.status, 200, good.text);
  assert.deepEqual(good.body.batch.sets[0].rows.map((r: any[]) => r[0]), [10, 9, 8]);
});

test('P1-8 用户 WHERE 含 OR 时与游标条件整体分组', async () => {
  const where = "label = 'odd' OR label = 'even'";
  const result = await api(
    `/data?connectionId=${conn.id}&table=da_rows&limit=100&where=${encodeURIComponent(where)}&after=${encodeURIComponent(JSON.stringify({ id: 5 }))}`,
  );
  assert.equal(result.status, 200, result.text);
  const ids = result.body.batch.sets[0].rows.map((r: any[]) => Number(r[0]));
  assert.ok(ids.length > 0);
  assert.ok(ids.every((id: number) => id > 5), `游标条件不能被 OR 分支绕掉：${ids}`);
  assert.match(result.body.sql, /\(.*OR.*\)\s+AND\s+\(/i);
  assert.equal(result.body.total, 10, 'COUNT 仍按原始 WHERE 统计');
});

test('P1-9 NULL 主键游标不再生成 = NULL / > NULL', async () => {
  const first = await api(`/data?connectionId=${conn.id}&table=da_null_pk&limit=2&offset=0`);
  assert.equal(first.status, 200, first.text);
  assert.deepEqual(first.body.batch.sets[0].rows.map((r: any[]) => r[0]), [null, 'a']);
  const next = await api(`/data?connectionId=${conn.id}&table=da_null_pk&limit=2&offset=0&after=${encodeURIComponent(JSON.stringify({ code: 'a' }))}`);
  assert.equal(next.status, 200, next.text);
  assert.deepEqual(next.body.batch.sets[0].rows.map((r: any[]) => r[0]), ['b', 'c']);
  const nullCursor = await api(`/data?connectionId=${conn.id}&table=da_null_pk&limit=2&offset=0&after=${encodeURIComponent(JSON.stringify({ code: null }))}`);
  assert.equal(nullCursor.status, 200, nullCursor.text);
  assert.doesNotMatch(nullCursor.body.sql, /(>|=)\s*NULL/i, '不得生成恒为 UNKNOWN 的比较式');
});

test('P1-7 宽表 insertMany 按参数上限降批：200 列 × 200 行（旧实现 40200 变量会失败）', async () => {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 200; i += 1) {
    const row: Record<string, unknown> = { id: i };
    if (i === 1) for (let c = 1; c <= 200; c += 1) row[`c${c}`] = `v${c}`;
    rows.push(row);
  }
  const inserted = await api<{ result: { affected: number } }>('/rows', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, table: 'da_wide', op: 'insertMany', rows }),
  });
  assert.equal(inserted.status, 200, inserted.text);
  assert.equal(inserted.body.result.affected, 200);
  const count = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, sql: 'SELECT COUNT(*) AS c FROM da_wide' }),
  });
  assert.equal(Number(count.body.batch.sets[0].rows[0][0]), 200);
  const check = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, sql: 'SELECT c200 FROM da_wide WHERE id = 1' }),
  });
  assert.equal(check.body.batch.sets[0].rows[0][0], 'v200', '首行宽列值完整写入');
});

test('P1-7 第二批冲突时整次 insertMany 回滚，不留第一批 200 行', async () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, name: i === 249 ? 'n0' : `n${i}` }));
  const failed = await api('/rows', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, table: 'da_dup', op: 'insertMany', rows }),
  });
  // 驱动（SQLite）对约束错误仍用默认 400，但文案必须如实报告已回滚且 0 行落盘。
  assert.equal(failed.status, 400, failed.text);
  assert.equal(failed.body.error.code, 'SQLITE_ERROR');
  assert.match(failed.body.error.message, /已回滚/);
  assert.match(failed.body.error.message, /写入 0 行/);
  const count = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, sql: 'SELECT COUNT(*) AS c FROM da_dup' }),
  });
  assert.equal(Number(count.body.batch.sets[0].rows[0][0]), 0, '第一批必须随事务回滚');
  // 事务会话已清理，同一连接仍可正常写入。
  const ok = await api('/rows', {
    method: 'POST',
    body: JSON.stringify({ connectionId: conn.id, table: 'da_dup', op: 'insert', values: { id: 1, name: 'after-rollback' } }),
  });
  assert.equal(ok.status, 200, ok.text);
});

test('P2-5 /data 数据查询与 COUNT 都带 executionId/signal/timeoutMs，count=0 跳过 COUNT', async () => {
  const captured: any[][] = [];
  const originalAny = gateway.manager.query as (...args: any[]) => Promise<any>;
  const original = originalAny.bind(gateway.manager);
  (gateway.manager as any).query = async (...args: any[]) => { captured.push(args); return original(...args); };
  try {
    const withCount = await api(`/data?connectionId=${conn.id}&table=da_rows&limit=2&offset=0`);
    assert.equal(withCount.status, 200, withCount.text);
    assert.equal(captured.length, 2, '应执行数据查询 + COUNT 两次');
    for (const args of captured) {
      const opts = args[2];
      assert.equal(typeof opts.executionId, 'string');
      assert.ok(opts.executionId.length > 0);
      assert.ok(opts.signal instanceof AbortSignal);
      assert.equal(typeof opts.timeoutMs, 'number');
    }
    assert.equal(captured[0][2].executionId, captured[1][2].executionId, '数据与 COUNT 共用同一 executionId');
    captured.length = 0;
    const skipped = await api(`/data?connectionId=${conn.id}&table=da_rows&limit=2&offset=0&count=0`);
    assert.equal(skipped.status, 200, skipped.text);
    assert.equal(skipped.body.total, -1);
    assert.equal(captured.length, 1, 'count=0 时不再执行全表 COUNT');
  } finally {
    (gateway.manager as any).query = original;
  }
});
