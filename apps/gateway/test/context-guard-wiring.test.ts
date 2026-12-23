import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentContextBundle, ToolCall } from '@aidb/core';
import { after, test } from 'node:test';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';
import type { ConnectionManager } from '../src/manager';
import type { GatewayConfig } from '../src/config';
import { Store } from '../src/store';
import { evaluateContextGuard } from '../src/agentContextGuard';
import { executeFixPlan } from '../src/commands/fixExecute';

const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: 'c1', name, args });

const bundle: AgentContextBundle = {
  connectionId: 'conn-1',
  database: 'shop',
  disabledTables: ['secrets'],
  disabledColumns: { orders: ['salary'] },
  tableMeta: {},
  columnMeta: {},
  relations: [],
};

test('evaluateContextGuard 在作用域内拦下禁用表、禁用列与系统目录查询', () => {
  const col = evaluateContextGuard(call('run_sql', { sql: 'SELECT o.salary FROM orders o' }), bundle, true);
  assert.equal(col.blocked?.error?.code, 'COLUMN_DISABLED');
  assert.deepEqual(col.disabledColumns, { orders: ['salary'] });

  const table = evaluateContextGuard(call('run_sql', { sql: 'SELECT * FROM secrets' }), bundle, true);
  assert.equal(table.blocked?.error?.code, 'TABLE_DISABLED');

  const catalog = evaluateContextGuard(call('run_sql', { sql: 'SELECT * FROM information_schema.columns' }), bundle, true);
  assert.equal(catalog.blocked?.error?.code, 'METADATA_BLOCKED');

  const columnTool = evaluateContextGuard(call('profile_column', { table: 'orders', column: 'salary' }), bundle, true);
  assert.equal(columnTool.blocked?.error?.code, 'COLUMN_DISABLED');

  const scan = evaluateContextGuard(call('schema_diff', { sourceConnectionId: 'a', targetConnectionId: 'b' }), bundle, true);
  assert.ok(scan.blocked, '全表扫描工具在存在禁用表时需要显式指定范围');
  assert.equal(scan.blocked?.error?.code, 'TABLE_SCOPE_REQUIRED');

  const allowed = evaluateContextGuard(call('run_sql', { sql: 'SELECT o.id FROM orders o' }), bundle, true);
  assert.equal(allowed.blocked, undefined);
});

test('evaluateContextGuard 跨库时关闭对象级禁用，但 SQL 文本检查仍生效', () => {
  const other = evaluateContextGuard(call('run_sql', { sql: 'SELECT o.salary FROM orders o' }), bundle, false);
  assert.equal(other.blocked?.error?.code, 'COLUMN_DISABLED');
  assert.deepEqual(other.disabledTables, []);
  assert.deepEqual(other.disabledColumns, {});

  const cross = evaluateContextGuard(call('profile_column', { table: 'orders', column: 'salary' }), bundle, false);
  assert.equal(cross.blocked, undefined, '跨库时列参数工具不套用源库的禁用列');

  const noBundle = evaluateContextGuard(call('run_sql', { sql: 'SELECT o.salary FROM orders o' }), undefined, true);
  assert.equal(noBundle.blocked, undefined);
});

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'aidb-ctx-wiring-'));
  const store = new Store(join(dir, 'store.sqlite'), 'test-secret');
  return { dir, store };
}

function fixFixture(store: Store, dir: string, sql: string) {
  const conn = store.createConnection({ name: 'Demo', engine: 'sqlite', database: join(dir, 'demo.sqlite') });
  store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
  const artifact = store.createArtifact({ type: 'fix', title: '修复', spec: { version: 1, type: 'fix', title: '修复' } });
  store.addArtifactRun({
    artifactId: artifact.id,
    status: 'succeeded',
    result: { mode: 'repair', connection: { connectionId: conn.id, database: conn.database }, plan: [{ sql, risk: 'write' }] },
  });
  return { conn, artifact };
}

test('fix 修复步骤在发 SQL 前被业务上下文拦住，dryRun 也如实标出', async () => {
  const { dir, store } = tempStore();
  try {
    const { conn, artifact } = fixFixture(store, dir, 'UPDATE orders SET amount = orders.salary + 1 WHERE id = 1');
    const queried: string[] = [];
    const manager = {
      async query(_id: string, sql: string) { queried.push(sql); return { sets: [], messages: [], durationMs: 1 }; },
    } as unknown as ConnectionManager;
    const config = { home: dir, backupDir: join(dir, 'backups') } as unknown as GatewayConfig;

    const dry = await executeFixPlan(store, manager, config, artifact.id, { confirm: 'EXECUTE', backup: false, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.executed, 0);
    assert.equal(dry.results[0]?.ok, false);
    assert.match(String(dry.results[0]?.error), /orders\.salary/);

    await assert.rejects(
      executeFixPlan(store, manager, config, artifact.id, { confirm: 'EXECUTE', backup: false }),
      (err: any) => err?.status === 403 && err?.code === 'COLUMN_DISABLED' && /修复计划第 1 步被业务上下文拦截/.test(err.message),
    );
    assert.deepEqual(queried, [], '被拦截的计划不得到达数据库（含事务与备份）');
    assert.equal(store.getArtifactRun(store.listArtifactRuns(artifact.id, 1)[0]!.id)?.id !== undefined, true);
    assert.equal(store.getConnection(conn.id)?.id, conn.id);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const home = mkdtempSync(join(tmpdir(), 'aidb-ctx-http-'));
for (const sub of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, sub), { recursive: true });
const TOKEN = 'ctx-wiring-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'ctx-wiring-secret',
  token: TOKEN,
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  attachmentDir: join(home, 'attachments'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});
await listenRandom(gateway.server);
const port = (gateway.server.address() as any).port;
const base = `http://127.0.0.1:${port}`;
after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

const api = (path: string, init: RequestInit = {}) =>
  fetch(`${base}/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });

test('图表解读与 MCP 桥共用业务上下文守卫（禁用列 400，不到数据库）', async () => {
  const conn = gateway.store.createConnection({ name: 'Blocked', engine: 'sqlite', database: join(home, 'blocked.sqlite') });
  gateway.store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
  gateway.store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'table', table: 'secrets', enabled: false });
  const sql = 'SELECT o.salary AS pay FROM orders o';

  const insight = await api('/agent/chart-insight', { method: 'POST', body: JSON.stringify({ connectionId: conn.id, database: conn.database, sql, mode: 'analyze' }) });
  const insightBody = (await insight.json()) as any;
  assert.equal(insight.status, 400, JSON.stringify(insightBody));
  assert.equal(insightBody.result?.error?.code, 'COLUMN_DISABLED');
  assert.equal(insightBody.error?.code, 'COLUMN_DISABLED');

  const bridge = await api('/agent/tools/run_sql', { method: 'POST', body: JSON.stringify({ args: { connectionId: conn.id, sql } }) });
  const bridgeBody = (await bridge.json()) as any;
  assert.equal(bridge.status, 400, JSON.stringify(bridgeBody));
  assert.equal(bridgeBody.result?.error?.code, 'COLUMN_DISABLED');

  const tableBridge = await api('/agent/tools/run_sql', { method: 'POST', body: JSON.stringify({ args: { connectionId: conn.id, sql: 'SELECT * FROM secrets' } }) });
  const tableBody = (await tableBridge.json()) as any;
  assert.equal(tableBridge.status, 400);
  assert.equal(tableBody.result?.error?.code, 'TABLE_DISABLED');

  // 换库名不关闭 SQL 文本检查
  const crossDb = await api('/agent/tools/run_sql', { method: 'POST', body: JSON.stringify({ args: { connectionId: conn.id, database: 'other_db', sql } }) });
  assert.equal(crossDb.status, 400);
  assert.equal(((await crossDb.json()) as any).result?.error?.code, 'COLUMN_DISABLED');
});
