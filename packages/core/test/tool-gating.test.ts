import test from 'node:test';
import assert from 'node:assert/strict';
import { providerTools } from '../src/agent/tools';
import { scopeAgentTools, toolScopeNote } from '../src/agent/toolScope';
import { AgentRuntime } from '../src/agent/runtime';
import { promptTokensOf } from '../src/agent/tokens';
import type { ProviderTool } from '../src/agent/types';
import type { Engine } from '../src/types';

/**
 * 工具目录作用域（docs/33 G2）。
 *
 * 裁剪的唯一依据是引擎能力位与权限姿态，判据全部写成「谁必须留下」而不是「谁被去掉」：
 * 藏掉一个用户正在用的入口，比多下发几个 schema 贵得多。
 */

const all = providerTools();
const names = (engines: Engine[], extra: Record<string, unknown> = {}) =>
  new Set(scopeAgentTools(all, { engines, ...extra }).tools.map((t) => t.name));
const dropped = (engines: Engine[], extra: Record<string, unknown> = {}) =>
  scopeAgentTools(all, { engines, ...extra }).dropped.map((d) => d.name);

/** 任何引擎都必须常驻的工具：计划、记忆、取回、结构探查、连接引导。 */
const ALWAYS = [
  'update_plan',
  'memory_write',
  'memory_search',
  'fetch_result',
  'inspect_schema',
  'search_objects',
  'list_connections',
  'probe_engine',
  'create_connection',
  'get_query_history',
  'render_chart',
  'analyze_chart',
  'forecast_chart',
  'audit_database',
  'check_data_quality',
];

test('SQL 引擎：藏掉讲不出来的方言与集合工具，索引入口必须留着', () => {
  const kept = names(['mysql']);
  for (const gone of ['run_mql', 'run_cypher', 'run_redis', 'run_cql', 'run_aql', 'search_index', 'write_line_protocol', 'create_collection', 'delete_collection', 'upsert_document', 'import_documents', 'delete_documents']) {
    assert.equal(kept.has(gone), false, `${gone} 对 MySQL 无意义`);
  }
  for (const must of ['run_sql', 'explain_sql', 'sample_rows', 'profile_column', 'manage_index', 'create_table', 'alter_table', 'drop_object', 'import_csv', 'schema_diff', 'recon_data', 'backup_database', 'begin_transaction']) {
    assert.equal(kept.has(must), true, `${must} 是 MySQL 的常规入口`);
  }
  // vector_search 不按语言裁剪：PG 的 pgvector 只讲 SQL，但向量检索是正当用法。
  assert.equal(kept.has('vector_search'), true);
});

test('文档型引擎：SQL 入口让位给 MQL，但集合与文档写入保留', () => {
  const kept = names(['mongodb']);
  assert.equal(kept.has('run_sql'), false);
  assert.equal(kept.has('explain_sql'), false);
  assert.equal(kept.has('run_mql'), true);
  assert.equal(kept.has('create_collection'), true);
  assert.equal(kept.has('upsert_document'), true);
  assert.equal(kept.has('delete_documents'), true);
  assert.equal(kept.has('manage_index'), true);
  // Mongo 没有关系型 DDL 与备份/结构同步（与产品界面一致）
  assert.equal(kept.has('create_table'), false);
  assert.equal(kept.has('backup_database'), false);
  assert.equal(kept.has('schema_diff'), false);
  // delete_collection 走 objectLifecycle，仍在
  assert.equal(kept.has('delete_collection'), true);
});

test('Weaviate/ES：没有 DDL 但能加字段的引擎保留 alter_table', () => {
  for (const engine of ['weaviate', 'elasticsearch'] as Engine[]) {
    const kept = names([engine]);
    assert.equal(kept.has('alter_table'), true, `${engine} 用 alter_table 追加字段/映射`);
    assert.equal(kept.has('create_table'), false);
    assert.equal(kept.has('run_sql'), false);
  }
  assert.equal(names(['elasticsearch']).has('search_index'), true);
});

test('时序引擎：SQL 只读，写入走行协议', () => {
  const kept = names(['influxdb']);
  assert.equal(kept.has('run_sql'), true);
  assert.equal(kept.has('write_line_protocol'), true);
  assert.equal(kept.has('create_table'), false);
  assert.equal(kept.has('upsert_document'), false);
});

test('多引擎取并集：跨连接查询是合法用法', () => {
  const kept = names(['mysql', 'elasticsearch', 'mongodb']);
  for (const must of ['run_sql', 'search_index', 'run_mql', 'upsert_document', 'create_table']) {
    assert.equal(kept.has(must), true, `${must} 在本机某个连接上可用`);
  }
  // 只剩所有连接都不支持的入口被裁掉
  assert.deepEqual(dropped(['mysql', 'elasticsearch', 'mongodb']).sort(), ['run_cql', 'run_cypher', 'run_aql', 'run_redis', 'write_line_protocol'].sort());
});

test('没有连接时一律不裁剪：宁可多下发，不可藏能力', () => {
  assert.equal(scopeAgentTools(all, {}).dropped.length, 0);
  assert.equal(scopeAgentTools(all, {}).tools.length, all.length);
  assert.equal(scopeAgentTools(all, { engines: [] }).dropped.length, 0);
});

test('只读姿态：写与结构类入口不出现在目录里，读取类照常', () => {
  const kept = names(['mysql'], { mode: 'readonly' });
  for (const gone of ['create_table', 'alter_table', 'drop_object', 'import_csv', 'generate_data', 'begin_transaction', 'commit_transaction', 'rollback_transaction', 'manage_pipeline', 'transfer_data']) {
    assert.equal(kept.has(gone), false, `${gone} 在只读姿态下必然被 deny`);
  }
  for (const must of ['run_sql', 'explain_sql', 'inspect_schema', 'export_result', 'create_connection', 'skill_write', 'memory_write', 'mcp_call', 'update_plan', 'fetch_result']) {
    assert.equal(kept.has(must), true, `${must} 不是业务库写入，不能被只读姿态藏掉`);
  }
  // 连接本身只读与只读姿态同口径
  const roConn = names(['mysql'], { connectionReadonly: true });
  assert.equal(roConn.has('drop_object'), false);
  assert.equal(roConn.has('run_sql'), true);
});

test('不变量：任何引擎/姿态组合都不吃掉计划、记忆与取回入口', () => {
  const engines: Engine[][] = [['mysql'], ['mongodb'], ['redis'], ['influxdb'], ['neo4j'], ['qdrant'], ['elasticsearch'], ['cassandra'], ['arangodb'], []];
  for (const list of engines) {
    for (const mode of ['ask', 'readonly', 'auto', 'full'] as const) {
      const kept = names(list, { mode });
      for (const must of ALWAYS) assert.equal(kept.has(must), true, `${list.join('/') || 'no-engine'} + ${mode} 丢了 ${must}`);
    }
  }
});

test('裁剪原因进提示词；没有裁剪时不加段落', () => {
  assert.equal(toolScopeNote([]), '');
  const note = toolScopeNote(scopeAgentTools(all, { engines: ['mongodb'] }).dropped);
  assert.match(note, /^## Tool scope\n/);
  assert.match(note, /run_sql \(not supported by the connected engine \(mongodb\)\)/);
  assert.match(note, /Never call them/);
  const multi = toolScopeNote(scopeAgentTools(all, { engines: ['mysql', 'mongodb'] }).dropped);
  assert.match(multi, /connected engines \(mysql, mongodb\)/);
});

test('收益：单引擎回合的工具 schema 占用显著下降', () => {  const before = promptTokensOf('', all);
  const after = promptTokensOf('', scopeAgentTools(all, { engines: ['mysql'] }).tools);
  assert.equal(after < before, true);
  assert.equal(before - after >= Math.floor(before * 0.15), true, `MySQL 回合只该省一点：before=${before} after=${after}`);
});

// ---------- 命令的工具分组（docs/33 G6）----------

test('分组白名单只收窄能力，且永远保留计划/记忆/取回', () => {
  const scoped = scopeAgentTools(all, { engines: ['mysql'], groups: ['sql'] });
  const kept = new Set(scoped.tools.map((tool) => tool.name));
  assert.equal(kept.has('run_sql'), true);
  assert.equal(kept.has('explain_sql'), true);
  assert.equal(kept.has('render_chart'), false, '分析组没勾选就不下发');
  assert.equal(kept.has('create_table'), false);
  for (const must of ['update_plan', 'memory_search', 'fetch_result']) {
    assert.equal(kept.has(must), true, `${must} 属于常驻组，不能被命令关掉`);
  }
  assert.ok(scoped.dropped.some((item) => item.name === 'render_chart' && /tool groups/.test(item.reason)));
});

test('多组勾选是并集；不勾选分组时与原来一致', () => {
  const two = new Set(scopeAgentTools(all, { engines: ['mysql'], groups: ['sql', 'analysis'] }).tools.map((tool) => tool.name));
  assert.equal(two.has('run_sql'), true);
  assert.equal(two.has('render_chart'), true);
  assert.equal(scopeAgentTools(all, { engines: ['mysql'] }).tools.length, all.length - scopeAgentTools(all, { engines: ['mysql'] }).dropped.length);
});

test('分组与只读姿态叠加：两条裁剪都生效', () => {
  const kept = new Set(scopeAgentTools(all, { engines: ['mysql'], groups: ['structure'], mode: 'readonly' }).tools.map((tool) => tool.name));
  assert.equal(kept.has('run_sql'), false, 'sql 组没勾选');
  assert.equal(kept.has('create_table'), false, '只读姿态把写类工具裁掉');
});

// ---------- runtime 侧的「目录即权限」 ----------

interface Step {
  calls?: string[];
  text?: string;
}

class GatedProvider {
  id = 'gated';
  label = 'Gated';
  requests: { tools: string[] }[] = [];
  private n = 0;
  constructor(private steps: Step[]) {}
  async *stream(req: { tools: { name: string }[] }): AsyncGenerator<unknown> {
    this.requests.push({ tools: req.tools.map((t) => t.name) });
    const step = this.steps[Math.min(this.n, this.steps.length - 1)];
    this.n += 1;
    for (const name of step.calls ?? []) yield { type: 'tool_call', call: { id: `c${this.n}_${name}`, name, args: {} } };
    if (step.text) yield { type: 'text', text: step.text };
    yield { type: 'done', stopReason: step.calls ? 'tool_use' : 'end_turn' };
  }
}

function runtimeFor(provider: GatedProvider, toolsOf: () => ProviderTool[], executed: string[]) {
  return new AgentRuntime({
    provider: provider as never,
    buildSystem: () => 'system',
    executeTool: async (call) => {
      executed.push(call.name);
      return { ok: true, summary: 'ok', data: {}, meta: { durationMs: 1 } };
    },
    requestApproval: async () => ({ decision: 'allow', scope: 'once' as const }),
    emit: () => undefined,
    generateId: () => `id_${Math.random().toString(36).slice(2, 8)}`,
    toolsOf,
  });
}

const runInput = {
  sessionId: 's1',
  userText: 'drop the staging table',
  mode: 'ask' as const,
  environment: 'dev' as const,
  connectionReadonly: false,
  history: [],
  context: {},
};

test('目录外的工具不执行：模型凭空写出名字也拦得住', async () => {
  const read = scopeAgentTools(all, { engines: ['mysql'], mode: 'readonly' });
  const executed: string[] = [];
  const provider = new GatedProvider([{ calls: ['drop_object'] }, { text: 'done' }]);
  const outcome = await runtimeFor(provider, () => read.tools, executed).run(runInput);
  assert.deepEqual(executed, [], '只读姿态下 drop_object 既不下发也不能被执行');
  assert.equal(outcome.status, 'done');
  assert.equal(outcome.toolCalls, 1);
});

test('回合内能力出现后立即可用：工具目录每步重取', async () => {
  const executed: string[] = [];
  let engines: Engine[] = ['mysql'];
  const provider = new GatedProvider([{ calls: ['run_mql'] }, { calls: ['run_mql'] }, { text: 'ok' }]);
  const runtime = runtimeFor(provider, () => scopeAgentTools(all, { engines }).tools, executed);
  // 第一步还没有 Mongo 连接 → 被拒；模拟 create_connection 之后第二步放行
  const first = await runtime.run({ ...runInput, userText: 'step one' });
  assert.equal(first.status, 'done');
  engines = ['mysql', 'mongodb'];
  const second = await runtimeFor(new GatedProvider([{ calls: ['run_mql'] }, { text: 'ok' }]), () => scopeAgentTools(all, { engines }).tools, executed).run(runInput);
  assert.equal(second.status, 'done');
  assert.deepEqual(executed, ['run_mql'], '新连接出现后同一工具必须能跑');
});

test('下发给模型的目录按当步作用域计算', async () => {
  const engines: Engine[] = ['mysql'];
  const executed: string[] = [];
  const provider = new GatedProvider([{ calls: ['run_sql'] }, { text: 'ok' }]);
  const runtime = runtimeFor(provider, () => scopeAgentTools(all, { engines }).tools, executed);
  await runtime.run(runInput);
  assert.equal(provider.requests.length >= 1, true);
  assert.equal(provider.requests[0].tools.includes('run_mql'), false);
  assert.equal(provider.requests[0].tools.includes('run_sql'), true);
  assert.equal(provider.requests[0].tools.length < all.length, true, '下发的是裁剪后的目录，不是整份 56 工具');
});
