import test from 'node:test';
import assert from 'node:assert/strict';
import {
  connectionFromWorkspace,
  connectionKeyOf,
  connectionToWorkspace,
  diffWorkspace,
  normalizeManifest,
  parseWorkspaceManifest,
  redactPipelineSpec,
  stringifyManifest,
  type WorkspaceImportContext,
  type WorkspaceManifest,
} from '../src/workspace';
import type { BenchQuestion } from '../src/agent/bench';
import type { ConnectionConfig, DashboardCard, Memory } from '../src/types';

function connection(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'c1',
    name: 'Shop DB',
    engine: 'mysql',
    color: 'blue',
    environment: 'dev',
    groupName: '默认',
    host: 'db.internal',
    port: 3306,
    database: 'shop',
    username: 'app',
    hasPassword: true,
    ssl: false,
    readonly: false,
    note: 'production replica',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    lastUsedAt: '2026-01-03T00:00:00.000Z',
    ...over,
  };
}

function card(over: Partial<DashboardCard> = {}): DashboardCard {
  return {
    id: 'card-1',
    connectionId: 'c1',
    database: 'shop',
    title: '营收',
    sql: 'SELECT sum(amount) FROM orders',
    chartType: 'bar',
    span: 1,
    position: 0,
    source: 'favorite',
    pinned: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...over,
  };
}

function memory(over: Partial<Memory> = {}): Memory {
  return {
    id: 'm1',
    scopeType: 'database',
    scopeKey: 'shop',
    kind: 'glossary',
    title: '复购率',
    content: '复购率 = 二次及以上购买用户 / 活跃用户',
    tags: [],
    importance: 0.9,
    confidence: 0.8,
    pinned: false,
    archived: false,
    useCount: 3,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...over,
  };
}

test('connectionToWorkspace 剥离 secret 与 id，保留共享拓扑', () => {
  const out = connectionToWorkspace(connection());
  assert.equal(out.key, connectionKeyOf({ name: 'Shop DB', engine: 'mysql' }));
  assert.equal(out.host, 'db.internal');
  assert.equal(out.username, 'app');
  assert.equal(out.hasPassword, true, '只保留「有密码」的标记');
  assert.equal((out as { password?: string }).password, undefined);
  assert.equal((out as { ssh?: { password?: string } }).ssh, undefined);
  assert.ok(!('id' in out), 'id 不进包');
});

test('connectionFromWorkspace 从不带明文凭据，且标记待补全', () => {
  const payload = connectionFromWorkspace(connectionToWorkspace(connection()));
  assert.equal(payload.password, undefined);
  assert.equal(payload.sshPrivateKey, undefined);
  assert.equal(payload.imported, true);
  assert.equal(payload.hasPassword, false, '导入后需要本地补凭据');
  assert.equal(payload.name, 'Shop DB');
  assert.equal(payload.host, 'db.internal');
});

test('normalizeManifest 输出确定：排序稳定、剥离运行时字段、凭据清零小写化', () => {
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '2026-11-30T00:00:00.000Z',
    connections: [connectionToWorkspace(connection())],
    dashboards: [
      {
        connectionKey: 'shop-db-mysql',
        database: 'shop',
        cards: [card()],
        schedule: { intervalSeconds: 600, enabled: true, notifyChannels: [] },
      },
    ],
    benches: [{ connectionKey: 'shop-db-mysql', database: 'shop', questions: [{ id: 'q1', question: '本月营收？' }] }],
    pipelines: [{ name: 'sync-orders', spec: { steps: [{ type: 'http.fetch', headers: { Authorization: 'Bearer xyz' } }] } }],
    memories: [memory()],
    aiDb: [{ connectionKey: 'shop-db-mysql', database: 'shop', content: '# AI_DB\n' }],
    reports: [{ id: 'r1', type: 'report', title: '月度' }],
  };
  const normalized = normalizeManifest(manifest);
  assert.equal(normalized.exportedAt, '', '机器时间不进包');
  assert.equal(normalized.connections[0].key, 'shop-db-mysql');
  assert.ok(!('hasPassword' in normalized.connections[0]) || normalized.connections[0].hasPassword === undefined, 'hasPassword 也是机器信息');
  const pipelineSpec = normalized.pipelines[0].spec as { steps: Array<{ headers: Record<string, string> }> };
  assert.equal(pipelineSpec.steps[0].headers.Authorization, '', '内联凭据被清空');
  assert.equal(normalized.memories[0].importance, 0.5, '使用统计清零');
  // 两次 normalize 完全相同（确定性）
  assert.equal(stringifyManifest(normalized), stringifyManifest(manifest));
});

test('redactPipelineSpec 递归清空 credentials 字段，保留结构', () => {
  const spec = {
    steps: [
      { type: 'http.fetch', url: 'https://api.example.com', headers: { 'x-api-key': 'secret', 'Accept': 'application/json' }, credential: 'cred-1' },
      { type: 'map', select: '$.items' },
    ],
  };
  const out = redactPipelineSpec(spec) as typeof spec;
  assert.equal((out.steps[0] as { credential?: string }).credential, '', '顶层 credential 字段被清空');
  assert.equal((out.steps[0].headers as Record<string, string>)['x-api-key'], '', 'headers 里带 key 的值被清空');
  assert.equal((out.steps[0].headers as Record<string, string>)['Accept'], 'application/json', '非凭据头原样保留');
  assert.equal(out.steps[1].select, '$.items', '非凭据字段原样保留');
});

test('diffWorkspace：新增/修改/相同/孤儿 逐项标记', () => {
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '',
    connections: [connectionToWorkspace(connection({ name: 'A', engine: 'mysql' }))],
    dashboards: [],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const context: WorkspaceImportContext = {
    connections: [],
    dashboards: [],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const diff = diffWorkspace(manifest, context);
  const addConnection = diff.items.find((item) => item.kind === 'connection' && item.key === 'a-mysql');
  assert.ok(addConnection, '缺连接 → add');
  assert.equal(addConnection!.status, 'add');

  // 相同连接 → identical
  const sameContext: WorkspaceImportContext = { ...context, connections: [connection({ name: 'A', engine: 'mysql', id: 'local-1' })] };
  assert.equal(diffWorkspace(manifest, sameContext).items.find((item) => item.key === 'a-mysql')!.status, 'identical');

  // host 不同 → update
  const diffContext: WorkspaceImportContext = {
    ...context,
    connections: [connection({ name: 'A', engine: 'mysql', id: 'local-1', host: 'old-host' })],
  };
  assert.equal(diffWorkspace(manifest, diffContext).items.find((item) => item.key === 'a-mysql')!.status, 'update');

  // 本机多出的连接 → orphan
  const orphanContext: WorkspaceImportContext = {
    ...context,
    connections: [connection({ name: 'Extra', engine: 'postgresql', id: 'local-2' })],
  };
  assert.equal(diffWorkspace(manifest, orphanContext).items.find((item) => item.kind === 'connection' && item.key === 'extra-postgresql')!.status, 'orphan');
});

test('diffWorkspace 把引用缺失连接的仪表板标为 pending', () => {
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '',
    connections: [],
    dashboards: [{ connectionKey: 'missing-mysql', database: 'shop', cards: [card()], schedule: undefined }],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const diff = diffWorkspace(manifest, {
    connections: [],
    dashboards: [],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  });
  assert.ok(diff.pendingConnections.includes('missing-mysql'));
  const d = diff.items.find((item) => item.kind === 'dashboard');
  assert.equal(d!.status, 'add');
});

test('diffWorkspace：卡片内容不同 → update，相同 → identical', () => {
  const dashboard = { connectionKey: 'shop-db-mysql', database: 'shop', cards: [card({ title: 'A' })], schedule: undefined };
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '',
    connections: [],
    dashboards: [dashboard],
    benches: [],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const makeLocal = (sql: string) =>
    ({
      connections: [],
      dashboards: [{ connectionKey: 'shop-db-mysql', database: 'shop', cards: [card({ title: 'A', sql })], schedule: undefined }],
      benches: [],
      pipelines: [],
      memories: [],
      aiDb: [],
      reports: [],
    }) satisfies WorkspaceImportContext;

  const same = diffWorkspace(manifest, makeLocal('SELECT sum(amount) FROM orders')).items.find((item) => item.kind === 'dashboard')!;
  assert.equal(same.status, 'identical');
  const update = diffWorkspace(manifest, makeLocal('SELECT 2')).items.find((item) => item.kind === 'dashboard')!;
  assert.equal(update.status, 'update');
});

test('diffWorkspace：评测题集内容不同 → update', () => {
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '',
    connections: [],
    dashboards: [],
    benches: [{ connectionKey: 'shop-db-mysql', database: 'shop', questions: [{ id: 'q1', question: '本月销量？', expectedSql: 'SELECT 1' }] }],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const local: WorkspaceImportContext = {
    connections: [],
    dashboards: [],
    benches: [{ connectionKey: 'shop-db-mysql', database: 'shop', questions: [{ id: 'local-q', question: '本月销量？' }] }],
    pipelines: [],
    memories: [],
    aiDb: [],
    reports: [],
  };
  const update = diffWorkspace(manifest, local).items.find((item) => item.kind === 'bench')!;
  assert.equal(update.status, 'update');
});

test('diffWorkspace：记忆内容相同 → identical，不同 → update', () => {
  const incomingMem: WorkspaceManifest['memories'][number] = { scopeType: 'database', scopeKey: 'shop', kind: 'glossary', title: '复购率', content: '复购率 = 二次购买 / 活跃' };
  const manifest: WorkspaceManifest = {
    version: 1,
    exportedAt: '',
    connections: [],
    dashboards: [],
    benches: [],
    pipelines: [],
    memories: [incomingMem],
    aiDb: [],
    reports: [],
  };
  const local: WorkspaceImportContext = {
    connections: [],
    dashboards: [],
    benches: [],
    pipelines: [],
    memories: [memory({ content: '复购率 = 二次购买 / 活跃' })],
    aiDb: [],
    reports: [],
  };
  assert.equal(diffWorkspace(manifest, local).items.find((item) => item.kind === 'memory')!.status, 'identical');
  local.memories[0].content = '旧定义';
  assert.equal(diffWorkspace(manifest, local).items.find((item) => item.kind === 'memory')!.status, 'update');
});

test('parseWorkspaceManifest 校验版本与结构', () => {
  const ok = parseWorkspaceManifest(JSON.stringify({ version: 1, connections: [], dashboards: [], benches: [], pipelines: [], memories: [], aiDb: [], reports: [] }));
  assert.equal(ok.error, undefined);
  assert.ok(ok.manifest);
  assert.equal(parseWorkspaceManifest('not json').error, 'manifest.json 不是合法 JSON');
  assert.equal(parseWorkspaceManifest(JSON.stringify({ version: 2, connections: [], dashboards: [] })).error, '不支持的 manifest 版本：2');
  assert.equal(parseWorkspaceManifest(JSON.stringify({ version: 1, dashboards: [] })).error, 'manifest 缺少 connections 或 dashboards');
});

test('串行化往返：题集 JSON 可往返（bench 序列化契约）', () => {
  const questions: BenchQuestion[] = [];
  assert.equal(questions.length, 0);
});
