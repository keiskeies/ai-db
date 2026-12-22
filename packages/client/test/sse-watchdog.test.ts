import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSseStream, TransportError, type TransportDeps } from '../src/index';

class TestError extends TransportError {
  constructor(message: string, opts: { code?: string; status?: number; hint?: string } = {}) {
    super(message, opts);
    this.name = 'TestError';
  }
}

const deps: TransportDeps = { makeError: (m, o) => new TestError(m, o) };

const enc = new TextEncoder();

/** chunks 逐块间隔 delayMs 发出，之后静默 keepOpenMs 再收尾（静默窗口模拟半开连接）。 */
function slowResponse(chunks: string[], delayMs: number, keepOpenMs = 0): Response {
  let i = 0;
  let cancelled = false;
  const startedAt = Date.now();
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(c) {
        return new Promise<void>((resolve) => {
          // 看门狗/中止会 cancel 本流：迟到定时器必须闭嘴，不然对已关 controller
          // enqueue/close 会抛 ERR_INVALID_STATE，变成测试外的 uncaughtException。
          setTimeout(() => {
            if (cancelled) return resolve();
            try {
              if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
              else if (Date.now() - startedAt < keepOpenMs) { /* 静默窗口：不发也不关 */ }
              else c.close();
            } catch {
              /* 已被取消或关闭 */
            }
            resolve();
          }, delayMs);
        });
      },
      cancel() {
        cancelled = true;
      },
    }),
);
}

const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

const isDone = (e: unknown) => (e as { type?: string })?.type === 'done';

test('expectTerminal：收到 done 正常收尾，不抛帧损坏', async () => {
  const seen: unknown[] = [];
  const res = slowResponse([': ping\n\n', frame({ type: 'table-done', table: 't' }), frame({ type: 'done' })], 0);
  await readSseStream(res, (e) => seen.push(e), { expectTerminal: true, isTerminal: isDone, byteIdleMs: 5000 }, deps, 5000);
  assert.equal(seen.length, 2);
});

test('expectTerminal：坏帧 + 无 done → SSE_FRAME_UNPARSEABLE，消息带帧数归因', async () => {
  const res = slowResponse(['data: {truncated\n\n', frame({ type: 'table-done', table: 't' })], 0);
  await assert.rejects(
    readSseStream(res, () => {}, { expectTerminal: true, isTerminal: isDone, byteIdleMs: 5000 }, deps, 5000),
    (e: TestError) => e.code === 'SSE_FRAME_UNPARSEABLE' && e.message.includes('2') && e.message.includes('1'),
  );
});

test('未开 expectTerminal：坏帧仍静默丢弃，回合等流行为不变', async () => {
  const seen: unknown[] = [];
  const res = slowResponse(['data: {truncated\n\n', frame({ type: 'x' })], 0);
  await readSseStream(res, (e) => seen.push(e), { byteIdleMs: 5000 }, deps, 5000);
  assert.equal(seen.length, 1);
});

test('全部坏帧一个事件没收到也报帧损坏（截坏的是首帧）', async () => {
  const res = slowResponse(['data: oops1\n\n', 'data: oops2\n\n'], 0);
  await assert.rejects(
    readSseStream(res, () => {}, { expectTerminal: true, isTerminal: isDone, byteIdleMs: 5000 }, deps, 5000),
    (e: TestError) => e.code === 'SSE_FRAME_UNPARSEABLE' && e.message.includes('2') && e.message.includes('2'),
  );
});

test('干净流自然结束但没有 done：维持静默收尾（归因不了就不误导）', async () => {
  const res = slowResponse([frame({ type: 'progress', table: 't' })], 0);
  await readSseStream(res, () => {}, { expectTerminal: true, isTerminal: isDone, byteIdleMs: 5000 }, deps, 5000);
});

test('事件层预算掐断等待：静默窗口按 eventIdleMs 报 eventIdleCode，而非等字节层', async () => {
  const startedAt = Date.now();
  // 发过正常帧后连接半开：不再有字节但也不 FIN。字节层上限给到 600s 也必须在
  // eventIdleMs 量级内报 TRANSFER_EVENT_IDLE（docs/38 T10 验收：45±5s 的微缩版）。
  const res = slowResponse([': ping\n\n', frame({ type: 'progress', table: 't' })], 20, 5000);
  await assert.rejects(
    readSseStream(res, () => {}, { eventIdleMs: 80, eventIdleCode: 'TRANSFER_EVENT_IDLE', byteIdleMs: 600_000 }, deps, 600_000),
    (e: TestError) => e.code === 'TRANSFER_EVENT_IDLE',
  );
  assert.ok(Date.now() - startedAt < 2000, '事件层应在 eventIdleMs 量级触发，不该等字节层 600s');
});

test('事件层静默有独立文案：eventIdleMessage 覆盖字节层 idleMessage', async () => {
  const res = slowResponse([': ping\n\n'], 10, 5000);
  await assert.rejects(
    readSseStream(res, () => {}, {
      eventIdleMs: 60,
      eventIdleCode: 'X',
      eventIdleMessage: 'evt-msg',
      idleCode: 'BYTE',
      idleMessage: 'byte-msg',
      byteIdleMs: 600_000,
    }, deps, 600_000),
    (e: TestError) => e.code === 'X' && e.message === 'evt-msg',
  );
});

test('用户中止优先：AbortError 原样抛出，不被帧归因或超时文案盖掉', async () => {
  const ac = new AbortController();
  const res = slowResponse([frame({ type: 'a' }), 'data: {bad\n\n'], 80, 5000);
  const p = readSseStream(res, () => {}, { signal: ac.signal, expectTerminal: true, isTerminal: isDone, eventIdleMs: 2000, byteIdleMs: 600_000 }, deps, 600_000);
  setTimeout(() => ac.abort(), 150);
  await assert.rejects(p, (e: Error) => e.name === 'AbortError');
});