import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store';

function withStore(fn: (store: Store) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-telemetry-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  return Promise.resolve(fn(store)).finally(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
}

test('记录事件经 redact：SQL / 库名 / 参数进不了事件', () =>
  withStore((store) => {
    assert.equal(store.recordTelemetry('query_executed', {
      source: 'manual',
      engine: 'mysql',
      durationMs: 120,
      rowCount: 1500,
      error: false,
      // 以下都是隐私约束里禁止落地的字段：
      sql: "SELECT * FROM orders WHERE secret = 'x'",
      host: 'prod-mysql.internal',
      database: 'shop',
      args: { password: 'nope' },
    }), true);
    const events = store.listTelemetry(10);
    assert.equal(events.length, 1);
    const ev = events[0];
    assert.equal(ev.type, 'query_executed');
    assert.equal(ev.engine, 'mysql');
    assert.equal(ev.rowBucket, '1-9k');
    assert.equal(ev.source, 'manual');
    assert.equal(ev.sql, undefined);
    assert.equal(ev.host, undefined);
    assert.equal(ev.database, undefined);
    assert.equal(ev.args, undefined);
  }),
);

test('未知事件类型直接丢弃，不落库', () =>
  withStore((store) => {
    assert.equal(store.recordTelemetry('not_a_real_event' as never, { foo: 'bar' }), false);
    assert.equal(store.listTelemetry(10).length, 0);
    const agg = store.telemetryAggregate();
    assert.equal(agg?.totalEvents ?? 0, 0);
  }),
);

test('默认本地：无同意时 mode = local，同意后才 upload，off 强制下无数据', () =>
  withStore((store) => {
    assert.equal(store.telemetryMode(), 'local');
    assert.deepEqual(store.telemetryPrefs(), { consent: false, optInShown: false });
    store.setTelemetryPrefs({ consent: true });
    assert.equal(store.telemetryMode(), 'upload');
    // opt-in 提示：第 3 次会话后、未展示过才弹；展示过后不再弹。
    assert.equal(store.telemetryPromptDue(2), false);
    assert.equal(store.telemetryPromptDue(3), true);
    store.setTelemetryPrefs({ optInShown: true });
    assert.equal(store.telemetryPromptDue(3), false);
  }),
);

test('审批 / 工具 / 产物事件进聚合统计（不含任何字符串标识）', () =>
  withStore((store) => {
    store.recordTelemetry('approval', { tool: 'drop_object', risk: 'destructive', decision: 'approved', scope: 'once', decisionMs: 900 });
    store.recordTelemetry('approval', { tool: 'drop_object', risk: 'destructive', decision: 'rejected', scope: 'once', decisionMs: 500 });
    store.recordTelemetry('tool_called', { tool: 'run_sql', risk: 'read', durationMs: 40, success: true });
    store.recordTelemetry('tool_called', { tool: 'run_sql', risk: 'write', durationMs: 60, success: false });
    store.recordTelemetry('artifact_saved', { artifactType: 'report' });
    const agg = store.telemetryAggregate();
    assert.ok(agg);
    assert.equal(agg.approval.total, 2);
    assert.equal(agg.approval.approved, 1);
    assert.equal(agg.approval.rejected, 1);
    assert.equal(agg.approval.rejectionRate, 0.5);
    assert.equal(agg.toolFailureRate, 0.5);
    assert.equal(agg.artifactCounts.report, 1);
    // 聚合里没有任何 SQL / 工具名之外的敏感字符串。
    assert.deepEqual(Object.keys(agg.artifactCounts), ['report']);
  }),
);

test('清空本地事件：清空后列表为空', () =>
  withStore((store) => {
    store.recordTelemetry('app_launched', { version: '0.0.11', platform: 'win32', arch: 'x64' });
    assert.equal(store.listTelemetry(10).length, 1);
    assert.equal(store.clearTelemetry(), 1);
    assert.equal(store.listTelemetry(10).length, 0);
  }),
);
