import test from 'node:test';
import assert from 'node:assert/strict';
import type { Response } from 'express';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { encodeSse, type ConnectionConfig } from '@aidb/core';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';
import { sseWrite } from '../src/routes/shared';
import { createTransferSseWriter, transferStreamAuditMeta } from '../src/features/routes';
import type { TransferEvent } from '../src/features/transfer';

// docs/38 T7/T8：/transfer/stream 与 /pipelines/:id/run 的 SSE 写入统一走 sseWrite 护栏
// （慢客户端积压 >1MB 时 destroy），审计 meta 增补 truncatedTables。
// 护栏本体 + 提取出的 writer/audit-meta 纯函数直测，再补一条 HTTP 端到端冒烟。

interface FakeResState {
  chunks: string[];
  writableEnded: boolean;
  destroyed: boolean;
  destroyCount: number;
  nextWriteOk: boolean;
  writableLength: number;
}

function fakeRes(): FakeResState & { write(chunk: string): boolean; destroy(): void } {
  return {
    chunks: [],
    writableEnded: false,
    destroyed: false,
    destroyCount: 0,
    nextWriteOk: true,
    writableLength: 0,
    write(chunk: string) {
      this.chunks.push(chunk);
      return this.nextWriteOk;
    },
    destroy() {
      this.destroyed = true;
      this.destroyCount += 1;
    },
  };
}

function asResponse(res: ReturnType<typeof fakeRes>): Response {
  return res as unknown as Response;
}

// 与 shared.ts 的 SSE_MAX_BUFFERED_BYTES 对齐（该常量未导出，测试侧同步字面量）。
const MAX_BUFFERED = 1024 * 1024;

test('sseWrite：背压超阈值时 destroy', () => {
  const res = fakeRes();
  res.nextWriteOk = false;
  res.writableLength = MAX_BUFFERED + 1;
  sseWrite(asResponse(res), 'data: x\n\n');
  assert.equal(res.destroyCount, 1);
  assert.equal(res.destroyed, true);
});

test('sseWrite：背压未超阈值不 destroy', () => {
  const res = fakeRes();
  res.nextWriteOk = false;
  res.writableLength = MAX_BUFFERED - 1;
  sseWrite(asResponse(res), 'data: x\n\n');
  assert.equal(res.destroyCount, 0);
  assert.equal(res.destroyed, false);
  assert.deepEqual(res.chunks, ['data: x\n\n']);
});

test('sseWrite：write 返回 true 时不 destroy', () => {
  const res = fakeRes();
  res.writableLength = MAX_BUFFERED + 1;
  sseWrite(asResponse(res), 'data: x\n\n');
  assert.equal(res.destroyCount, 0);
});

test('sseWrite：writableEnded / destroyed 后不再写入', () => {
  const ended = fakeRes();
  ended.writableEnded = true;
  sseWrite(asResponse(ended), 'data: x\n\n');
  assert.deepEqual(ended.chunks, []);
  const destroyed = fakeRes();
  destroyed.destroyed = true;
  sseWrite(asResponse(destroyed), 'data: x\n\n');
  assert.deepEqual(destroyed.chunks, []);
});

test('createTransferSseWriter：stopped / writableEnded 守护', () => {
  const res = fakeRes();
  let stopped = false;
  const writer = createTransferSseWriter(asResponse(res), () => stopped);
  const event: TransferEvent = { type: 'start', mode: 'append', tables: ['users'] };
  writer.ping();
  writer.send(event);
  assert.deepEqual(res.chunks, [': ping\n\n', encodeSse(event)]);
  stopped = true;
  writer.ping();
  writer.send(event);
  assert.equal(res.chunks.length, 2, 'finished/closed 后不得再写帧');
  stopped = false;
  res.writableEnded = true;
  writer.send(event);
  assert.equal(res.chunks.length, 2, 'writableEnded 后不得再写帧');
});

test('createTransferSseWriter：慢客户端积压时经 sseWrite destroy，后续帧短路', () => {
  const res = fakeRes();
  res.nextWriteOk = false;
  res.writableLength = MAX_BUFFERED + 1;
  const writer = createTransferSseWriter(asResponse(res), () => false);
  const event: TransferEvent = { type: 'start', mode: 'append', tables: ['users'] };
  writer.send(event);
  assert.equal(res.destroyCount, 1);
  // destroy 后 sseWrite 因 destroyed 短路：真实链路由 close 事件置 closed，
  // fake 层只验证不会再向已销毁的流写数据。
  writer.send(event);
  assert.equal(res.chunks.length, 1);
});

test('transferStreamAuditMeta：truncatedTables 透传与缺省 fail-safe', () => {
  const meta = transferStreamAuditMeta({
    sourceId: 'c1',
    requestedTables: ['a', 'b'],
    result: {
      results: [
        { table: 'a', status: 'ok', rows: 7, created: false, truncated: true },
        { table: 'b', status: 'error', rows: 0, created: false, truncated: false, error: 'boom' },
      ],
      totalRows: 7,
      truncatedTables: 1,
    },
    aborted: false,
  });
  assert.equal(meta.truncatedTables, 1);
  assert.equal(meta.tables, 2);
  assert.equal(meta.rows, 7);
  assert.equal(meta.failed, 1);
  assert.equal(meta.aborted, false);
  // 传输实现并行落地中：结果缺字段 / 缺失结果都必须落 0，而不是 undefined。
  const legacy = transferStreamAuditMeta({
    sourceId: 'c1',
    requestedTables: ['a'],
    result: { results: [], totalRows: 0, createdTables: 0 } as never,
    aborted: false,
  });
  assert.equal(legacy.truncatedTables, 0);
  const failed = transferStreamAuditMeta({
    sourceId: 'c1',
    requestedTables: ['a', 'b', 'c'],
    failure: '传输失败',
    aborted: true,
  });
  assert.equal(failed.tables, 3, '无结果时回退到请求表数');
  assert.equal(failed.rows, 0);
  assert.equal(failed.truncatedTables, 0);
  assert.equal(failed.aborted, true);
  assert.equal(failed.error, '传输失败');
});

// ---------- HTTP 端到端冒烟：帧序 + 审计 truncatedTables ----------

const home = mkdtempSync(join(tmpdir(), 'aidb-transfer-sse-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });
const TOKEN = 'transfer-sse-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'transfer-sse-secret',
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
const port = (gateway.server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;
const headers = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };

test.after(async () => {
  await gateway.close();
  // Windows 上 SQLite 句柄释放稍有延迟，清理失败不应让测试变红。
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

let demo: ConnectionConfig;
test('demo 连接就绪', async () => {
  const response = await fetch(`${base}/api/bootstrap`, { headers });
  const body = (await response.json()) as { connections: ConnectionConfig[] };
  demo = body.connections.find((item) => item.engine === 'sqlite')!;
  assert.ok(demo, 'demo 连接存在');
});

test('/transfer/stream 帧序完整且审计 meta.truncatedTables 落 0', async () => {
  const response = await fetch(`${base}/api/transfer/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ sourceId: demo.id, targetId: demo.id, tables: ['users'], mode: 'append' }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const text = await response.text();
  const events = text
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith('event: '))
    .map((frame) => JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as { type: string });
  assert.ok(events.length > 0, text.slice(0, 400));
  assert.equal(events[0].type, 'start');
  assert.equal(events[events.length - 1].type, 'done');
  assert.ok(!events.some((event) => event.type === 'error'), '正常路径不应出现 error 终结帧');
  const audit = await fetch(`${base}/api/audit?connectionId=${demo.id}&limit=50`, { headers });
  const entries = (await audit.json()) as { entries: Array<{ tool?: string; meta?: Record<string, unknown> }> };
  const transferEntry = entries.entries.find((entry) => entry.tool === 'data.transfer');
  assert.ok(transferEntry, '审计里应有 data.transfer 条目');
  assert.equal(transferEntry.meta?.truncatedTables, 0, 'demo 自搬 append 不应有截断');
  assert.equal(transferEntry.meta?.sourceId, demo.id);
  assert.equal(transferEntry.meta?.aborted, false);
});
