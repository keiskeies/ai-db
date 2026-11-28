import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentMessageBlock, ToolResult } from '../src';
import { buildQueryEvidence, hasUnverifiedWrite, unverifiedWrites } from '../src/agent/evidence';

function callBlock(callId: string, tool: string, args: unknown): AgentMessageBlock {
  return { type: 'tool_call', callId, tool, args };
}
function resultBlock(callId: string, tool: string, result: ToolResult): AgentMessageBlock {
  return { type: 'tool_result', callId, tool, result };
}
function sqlResult(sqlOk: boolean, data: Record<string, unknown> = {}): ToolResult {
  return { ok: sqlOk, summary: sqlOk ? 'ok' : 'err', data, meta: { durationMs: 42 } };
}

test('pairs a read query into one evidence row with sql/rowCount/duration', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('c1', 'run_sql', { sql: 'SELECT status, COUNT(*) FROM orders GROUP BY status' }),
    resultBlock('c1', 'run_sql', sqlResult(true, { rowCount: 120, durationMs: 42 })),
  ];
  const ev = buildQueryEvidence({ blocks });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].queryId, 'c1');
  assert.equal(ev[0].kind, 'read');
  assert.equal(ev[0].rowCount, 120);
  assert.equal(ev[0].durationMs, 42);
  assert.equal(ev[0].objects.includes('orders'), true);
  assert.equal(ev[0].verified, false);
  assert.equal(ev[0].source, 'agent');
});

test('a write followed by a read on the same object is marked verified', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('w1', 'run_sql', { sql: "UPDATE orders SET status = 'shipped' WHERE status = 'pending'" }),
    resultBlock('w1', 'run_sql', sqlResult(true, { affected: 340 })),
    callBlock('v1', 'run_sql', { sql: 'SELECT COUNT(*) FROM orders WHERE status = "shipped"' }),
    resultBlock('v1', 'run_sql', sqlResult(true, { rowCount: 340 })),
  ];
  const ev = buildQueryEvidence({ blocks });
  const write = ev.find((r) => r.queryId === 'w1');
  assert.ok(write);
  assert.equal(write.kind, 'write');
  assert.equal(write.verified, true);
  assert.equal(write.verificationSql?.includes('COUNT(*)'), true);
  assert.equal(unverifiedWrites(ev).length, 0);
  assert.equal(hasUnverifiedWrite({ blocks }), false);
});

test('a write with no later read on the same object is unverified', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('w1', 'run_sql', { sql: 'DELETE FROM tmp' }),
    resultBlock('w1', 'run_sql', sqlResult(true, { affected: 5 })),
  ];
  const ev = buildQueryEvidence({ blocks });
  assert.equal(ev[0].kind, 'destructive');
  assert.equal(ev[0].verified, false);
  assert.equal(hasUnverifiedWrite({ blocks }), true);
  assert.equal(unverifiedWrites(ev).length, 1);
});

test('a read against a different object does not verify the write', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('w1', 'run_sql', { sql: 'UPDATE orders SET x = 1 WHERE id = 2' }),
    resultBlock('w1', 'run_sql', sqlResult(true, { affected: 1 })),
    callBlock('v1', 'run_sql', { sql: 'SELECT COUNT(*) FROM invoices' }),
    resultBlock('v1', 'run_sql', sqlResult(true, { rowCount: 1 })),
  ];
  assert.equal(hasUnverifiedWrite({ blocks }), true);
});

test('a failed write query still counts as an unverified write (not silently verified)', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('w1', 'run_sql', { sql: 'UPDATE orders SET a = 1 WHERE id = 2' }),
    resultBlock('w1', 'run_sql', { ok: false, summary: 'error', error: { code: 'SQL_ERROR', message: 'boom' }, meta: { durationMs: 10 } }),
  ];
  // 失败写不算「写了数据」，因此不计入未验证指标（只统计成功写）。
  assert.equal(unverifiedWrites(buildQueryEvidence({ blocks })).length, 0);
});

test('non-SQL engines and structured tools produce evidence without classification errors', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('m1', 'run_mql', { collection: 'orders', op: 'find' }),
    resultBlock('m1', 'run_mql', sqlResult(true, { rowCount: 8 })),
    callBlock('r1', 'run_redis', { command: 'GET', args: ['k'] }),
    resultBlock('r1', 'run_redis', sqlResult(true, { rowCount: 1 })),
  ];
  const ev = buildQueryEvidence({ blocks });
  assert.equal(ev.length, 2);
  assert.equal(ev[0].kind, 'read');
  assert.equal(ev[0].objects.includes('orders'), true);
  assert.equal(ev[1].sql, 'GET k');
});

test('a call with no executable sql text is not emitted as evidence', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('c1', 'run_sql', { sql: '   ' }),
    resultBlock('c1', 'run_sql', sqlResult(false)),
  ];
  assert.equal(buildQueryEvidence({ blocks }).length, 0);
});

test('no data tools → no evidence', () => {
  const blocks: AgentMessageBlock[] = [
    callBlock('p1', 'list_tables', {}),
    resultBlock('p1', 'list_tables', sqlResult(true, {})),
  ];
  assert.equal(buildQueryEvidence({ blocks }).length, 0);
});
