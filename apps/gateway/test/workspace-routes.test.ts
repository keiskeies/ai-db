import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { WorkspaceManifest } from '@aidb/core';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';

/**
 * 工作区包（docs/28 E1）REST 端到端验证：导出 manifest → 差异 → 逐项导入。
 * 通过真实 HTTP 与 store 双通道验证脱敏、diff、pending 连接与写回不泄密。
 */

const home = mkdtempSync(join(tmpdir(), 'aidb-workspace-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'context']) mkdirSync(join(home, dir), { recursive: true });
const TOKEN = 'workspace-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'workspace-secret',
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
const store = gateway.store;

async function api<T = any>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}/api${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

test.after(async () => {
  await gateway.close();
  // Windows 上 sqlite/端口句柄释放有延迟，重试删除
  for (let i = 0; i < 5; i += 1) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
});

test('导出 manifest：无密码、有 diff、import 不泄密且不越权', async () => {
  // 用 store 造数据，REST 只验证边界
  const conn = store.createConnection({ name: 'shop', engine: 'mysql', host: 'db.internal', port: 3306, database: 'shop', username: 'app', password: 'secret-pass' });
  const card = store.insertDashboardCard({ connectionId: conn.id, database: 'shop', title: '销售', sql: 'SELECT sum(amount) FROM orders', chartType: 'bar' });
  store.insertDashboardCard({ connectionId: conn.id, database: 'shop', title: '另张卡', sql: 'SELECT count(*) FROM users', chartType: 'bar' });
  store.setDashboardSchedule({ connectionId: conn.id, database: 'shop', intervalSeconds: 3600, enabled: true });
  store.replaceBenchQuestions(conn.id, 'shop', [{ question: '本月销售额' }]);
  store.createPipeline({ name: 'nightly', description: '夜间汇总', connectionId: conn.id, database: 'shop', spec: { version: 1, steps: [] } });
  store.upsertMemoryCandidate({ scopeType: 'connection', scopeKey: `${conn.id}`, kind: 'glossary', title: '订单', content: 'orders 表', importance: 0.9, confidence: 0.8 });

  const exported = await api<{ manifest: WorkspaceManifest }>('/workspace/manifest');
  assert.equal(exported.status, 200);
  const manifest = exported.body.manifest;
  // createGateway 会自带「Demo · Shop DB」演示连接，断言我们创建的 shop 一定在其中
  assert.ok(manifest.connections.some((c) => c.name === 'shop'), `connections: ${JSON.stringify(manifest.connections.map((c: any) => c.name))}`);
  const wsConn = manifest.connections.find((c: any) => c.name === 'shop')!;
  assert.equal(wsConn.name, 'shop');
  assert.ok(wsConn.key, '导出连接带 key');
  assert.equal('password' in wsConn, false, '导出不带明文密码字段');
  assert.ok(!wsConn.ssh || !('password' in wsConn.ssh), '导出不带 ssh 密码');
  const shopDash = manifest.dashboards.find((d: any) => d.connectionKey === wsConn.key);
  assert.ok(shopDash, `dashboards: ${JSON.stringify(manifest.dashboards)}`);
  assert.equal(shopDash.cards.length, 2);
  assert.equal(manifest.benches[0].questions[0].question, '本月销售额');
  assert.equal(manifest.memories[0].title, '订单');
  assert.equal(manifest.pipelines[0].name, 'nightly');

  // diff：本地与包内容一致 → 全 identical
  const diff = await api('/workspace/diff', { method: 'POST', body: JSON.stringify({ manifest }) });
  assert.equal(diff.status, 200);
  const identical = diff.body.items?.filter((item: any) => item.status === 'identical') ?? [];
  assert.ok(identical.length >= 4, `应至少 4 项 identical，实际 ${identical.length}`);

  // 改一张卡再 diff → update
  store.updateDashboardCard(card.id, { sql: 'SELECT sum(amount) * 2 FROM orders' });
  const diff2 = await api('/workspace/diff', { method: 'POST', body: JSON.stringify({ manifest }) });
  assert.equal(diff2.status, 200);
  const updated = diff2.body.items?.filter((item: any) => item.status === 'update') ?? [];
  assert.ok(updated.some((item: any) => item.kind === 'dashboard'), '改卡后应有 dashboard update');

  // import：把改动反向写回（replace dashboard），并确认连接密码没被写回
  const shopKey = wsConn.key!;
  const shopDashKey = `${shopDash.connectionKey}/${shopDash.database}`;
  const decisions = [
    { kind: 'connection', key: shopKey, choice: 'replace' },
    { kind: 'dashboard', key: shopDashKey, choice: 'replace' },
  ];
  const imported = await api('/workspace/import', { method: 'POST', body: JSON.stringify({ manifest, decisions }) });
  assert.equal(imported.status, 200);
  assert.ok(imported.body.applied.length >= 2, '至少应用连接与仪表板');

  const restored = store.listDashboardCards(conn.id, 'shop');
  assert.equal(restored.find((c) => c.title === '销售')?.sql, 'SELECT sum(amount) FROM orders', 'replace 应还原包内 SQL');

  // 密码：check store 里的连接仍是原来的（不泄密，不覆盖本地凭据）
  const stored = store.listConnections().find((c) => c.name === 'shop')!;
  assert.equal(stored.hasPassword, true, '导入不得抹掉本地已有凭据');

  // pending 连接：导入的包引用本地不存在的连接 → 报告 pending
  const alien = await api('/workspace/import', {
    method: 'POST',
    body: JSON.stringify({
      manifest: { ...manifest, connections: [], dashboards: [{ connectionKey: 'nope', database: 'nope', cards: [{ title: 'x', sql: 'SELECT 1', chartType: 'metric' }] }] },
      decisions: [{ kind: 'dashboard', key: 'nope/nope', choice: 'replace' }],
    }),
  });
  assert.equal(alien.status, 200);
  assert.ok(alien.body.pendingConnections.includes('nope'), '缺连接的仪表板应进 pending');
});

test('import 无 manifest 报 400', async () => {
  const res = await api('/workspace/import', { method: 'POST', body: JSON.stringify({ decisions: [] }) });
  assert.equal(res.status, 400);
});

test('逐项冲突决策：keep 不动本地、replace 全覆盖、merge 只并新增', async () => {
  const conn = store.createConnection({ name: 'team', engine: 'postgresql', host: 'pg.internal', port: 5432, database: 'analytics', username: 'ro', password: 'pg-secret' });
  const existing = store.insertDashboardCard({ connectionId: conn.id, database: 'analytics', title: '本地口径', sql: 'SELECT 1 AS local', chartType: 'line' });
  store.insertDashboardCard({ connectionId: conn.id, database: 'analytics', title: '本地另一张', sql: 'SELECT 2 AS two', chartType: 'bar' });

  const manifest: WorkspaceManifest = {
    version: 1 as const,
    exportedAt: new Date().toISOString(),
    connections: [
      { key: 'team-postgresql', name: 'team', engine: 'postgresql', host: 'pg.internal', port: 5432, database: 'analytics', username: 'ro' },
    ],
    dashboards: [
      {
        connectionKey: 'team-postgresql',
        database: 'analytics',
        cards: [
          // 与本地同 title 不同 sql → 若决策为 keep 则本地口径不动；replace 则被覆盖
          { title: '本地口径', sql: 'SELECT 999 AS from_package', chartType: 'line' },
          // 本地都没有的 → merge 会新增
          { title: '包内新卡', sql: 'SELECT 3 AS three', chartType: 'bar' },
        ],
      },
    ],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };

  // keep：连接与仪表板都选「保留本地」→ 本地卡片原样
  const keepRes = await api('/workspace/import', {
    method: 'POST',
    body: JSON.stringify({
      manifest,
      decisions: [
        { kind: 'connection', key: 'team-postgresql', choice: 'keep' },
        { kind: 'dashboard', key: 'team-postgresql/analytics', choice: 'keep' },
      ],
    }),
  });
  assert.equal(keepRes.status, 200);
  let cards = store.listDashboardCards(conn.id, 'analytics');
  assert.equal(cards.find((c) => c.title === '本地口径')?.sql, 'SELECT 1 AS local', 'keep 应保留本地 SQL');
  assert.equal(cards.some((c) => c.title === '包内新卡'), false, 'keep 不应新增卡片');

  // merge：只并新增「包内新卡」，同 title 的本地卡不动
  const mergeRes = await api('/workspace/import', {
    method: 'POST',
    body: JSON.stringify({
      manifest,
      decisions: [
        { kind: 'connection', key: 'team-postgresql', choice: 'merge' },
        { kind: 'dashboard', key: 'team-postgresql/analytics', choice: 'merge' },
      ],
    }),
  });
  assert.equal(mergeRes.status, 200);
  cards = store.listDashboardCards(conn.id, 'analytics');
  assert.equal(cards.find((c) => c.title === '本地口径')?.sql, 'SELECT 1 AS local', 'merge 不覆盖本地同 title 卡');
  assert.equal(cards.some((c) => c.title === '包内新卡'), true, 'merge 应新增包内独有卡');

  // replace：包内版本全覆盖，只留下包里的两张卡
  const replaceRes = await api('/workspace/import', {
    method: 'POST',
    body: JSON.stringify({
      manifest,
      decisions: [
        { kind: 'connection', key: 'team-postgresql', choice: 'replace' },
        { kind: 'dashboard', key: 'team-postgresql/analytics', choice: 'replace' },
      ],
    }),
  });
  assert.equal(replaceRes.status, 200);
  cards = store.listDashboardCards(conn.id, 'analytics');
  assert.equal(cards.find((c) => c.title === '本地口径')?.sql, 'SELECT 999 AS from_package', 'replace 应使用包内 SQL');
  assert.equal(cards.some((c) => c.title === '本地另一张'), false, 'replace 应删掉本地独有卡');
  assert.equal(cards.some((c) => c.title === '包内新卡'), true);
});
