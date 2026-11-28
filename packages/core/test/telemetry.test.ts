import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RingBuffer,
  aggregateEvents,
  optInPromptDue,
  redactEvent,
  resolveTelemetryMode,
  rowBucketOf,
  tokenBucketOf,
  type TelemetryEvent,
} from '@aidb/core';

const TS = '2026-11-28T00:00:00.000Z';
const fixedNow = () => TS;

test('rowBucketOf buckets counts sensibly', () => {
  assert.equal(rowBucketOf(0), 'empty');
  assert.equal(rowBucketOf(50), '1-99');
  assert.equal(rowBucketOf(500), '100-999');
  assert.equal(rowBucketOf(5000), '1-9k');
  assert.equal(rowBucketOf(50_000), '10-99k');
  assert.equal(rowBucketOf(500_000), '100k+');
  assert.equal(rowBucketOf(NaN), 'empty');
});

test('tokenBucketOf buckets tokens sensibly', () => {
  assert.equal(tokenBucketOf(0), '0');
  assert.equal(tokenBucketOf(500), '<1k');
  assert.equal(tokenBucketOf(5_000), '4-16k');
  assert.equal(tokenBucketOf(100_000), '64k+');
});

test('redact drops SQL / db names / params even if the hook leaks them', () => {
  const ev = redactEvent(
    'query_executed',
    {
      source: 'manual',
      engine: 'mysql',
      durationMs: 42,
      rowCount: 1234,
      error: false,
      // 误传的敏感字段必须被剥掉：
      sql: 'SELECT * FROM orders WHERE id = 1',
      database: 'shop',
      table: 'orders',
      host: 'prod-mysql',
      args: ['x'],
    },
    fixedNow,
  );
  assert.ok(ev);
  const keys = Object.keys(ev).sort();
  assert.deepEqual(keys, ['durationMs', 'engine', 'error', 'rowBucket', 'source', 'ts', 'type']);
  assert.equal(ev.source, 'manual');
  assert.equal(ev.rowBucket, '1-9k');
  assert.equal(ev.engine, 'mysql');
  assert.equal(ev.durationMs, 42);
  assert.equal('sql' in ev, false);
  assert.equal('database' in ev, false);
  assert.equal('table' in ev, false);
});

test('redact ignores unknown event types', () => {
  assert.equal(redactEvent('nonsense_event' as never, { foo: 'bar' }, fixedNow), null);
});

test('redact drops non-enum values instead of storing raw strings', () => {
  const ev = redactEvent('approval', { decision: 'approve_everything_weird', tool: 'run_sql' }, fixedNow);
  assert.ok(ev);
  assert.equal('decision' in ev, false, 'non-enum decision must be dropped');
  assert.equal(ev.tool, 'run_sql');
});

test('redact clamps and validates version + tool names', () => {
  const ev = redactEvent('tool_called', { tool: 'drop_table', risk: 'destructive', success: true, durationMs: 99 }, fixedNow);
  assert.ok(ev);
  assert.equal(ev.tool, 'drop_table');
  assert.equal(ev.risk, 'destructive');
  assert.equal(ev.success, true);
  assert.equal(ev.durationMs, 99);
});

test('redact rejects hostile version strings (no path/newline injection)', () => {
  const ev = redactEvent('app_launched', { version: '../../etc/passwd', platform: 'win32', arch: 'x64' }, fixedNow);
  assert.ok(ev);
  assert.equal('version' in ev, false, 'non-version-like string must be dropped');
  assert.equal(ev.platform, 'win32');
});

test('redact tokenBucket comes from tokensIn+tokensOut, not raw token values', () => {
  const ev = redactEvent('agent_turn', { modelTier: 'medium', steps: 4, durationMs: 1000, tokensIn: 3000, tokensOut: 2500, stopReason: 'done' }, fixedNow);
  assert.ok(ev);
  assert.equal(ev.tokenBucket, '4-16k');
  assert.equal(ev.stopReason, 'done');
  assert.equal('tokensIn' in ev, false);
});

test('resolveTelemetryMode: off is a hard kill switch', () => {
  assert.equal(resolveTelemetryMode({ forced: 'off', userConsent: true }), 'off');
  assert.equal(resolveTelemetryMode({ forced: 'off' }), 'off');
});

test('resolveTelemetryMode: default is local, consent upgrades to upload unless forced local', () => {
  assert.equal(resolveTelemetryMode({}), 'local');
  assert.equal(resolveTelemetryMode({ userConsent: true }), 'upload');
  assert.equal(resolveTelemetryMode({ userConsent: true, forced: 'local' }), 'local');
  assert.equal(resolveTelemetryMode({ userConsent: false, forced: 'upload' }), 'local');
});

test('optInPromptDue fires on the 3rd session, only once', () => {
  assert.equal(optInPromptDue(2, false), false);
  assert.equal(optInPromptDue(3, false), true);
  assert.equal(optInPromptDue(5, true), false, 'already shown, no re-prompt');
  assert.equal(optInPromptDue(3, true), false);
});

test('RingBuffer evicts oldest beyond capacity', () => {
  const rb = new RingBuffer<string>(3);
  for (const s of ['a', 'b', 'c', 'd', 'e']) rb.push(s);
  assert.deepEqual([...rb.all()], ['c', 'd', 'e']);
  rb.clear();
  assert.equal(rb.size, 0);
});

test('aggregateEvents computes rates from redacted events only', () => {
  const events: TelemetryEvent[] = [
    redactEvent('query_executed', { source: 'agent', engine: 'sqlite', durationMs: 100, rowCount: 5, error: false }, fixedNow)!,
    redactEvent('query_executed', { source: 'manual', engine: 'sqlite', durationMs: 300, rowCount: 0, error: true }, fixedNow)!,
    redactEvent('approval', { tool: 'run_sql', decision: 'approved' }, fixedNow)!,
    redactEvent('approval', { tool: 'run_sql', decision: 'rejected' }, fixedNow)!,
    redactEvent('tool_called', { tool: 'run_sql', risk: 'read', success: true }, fixedNow)!,
    redactEvent('tool_called', { tool: 'run_sql', risk: 'write', success: false }, fixedNow)!,
    redactEvent('agent_turn', { stopReason: 'done', steps: 2, durationMs: 1000, tokensIn: 100, tokensOut: 100 }, fixedNow)!,
    redactEvent('artifact_saved', { artifactType: 'dashboard' }, fixedNow)!,
    redactEvent('answer_feedback', { rating: 'good' }, fixedNow)!,
  ];
  const agg = aggregateEvents(events);
  assert.equal(agg.totalEvents, 9);
  assert.equal(agg.byType.query_executed, 2);
  assert.equal(agg.queryErrorRate, 0.5);
  assert.equal(agg.approval.total, 2);
  assert.equal(agg.approval.rejectionRate, 0.5);
  assert.equal(agg.toolFailureRate, 0.5);
  assert.equal(agg.agentStopReasons.done, 1);
  assert.equal(agg.artifactCounts.dashboard, 1);
  assert.equal(agg.feedback.good, 1);
  assert.equal(agg.durationMs.queryP50, 200, 'median of [100, 300] is 200');
  assert.equal(agg.durationMs.queryMax, 300);
});
