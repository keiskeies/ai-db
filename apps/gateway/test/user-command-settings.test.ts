import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway } from '../src/server';
import { AgentHost } from '../src/agentHost';
import { ToolExecutor } from '../src/executor';
import { listenRandom } from './helpers';

/**
 * 自定义命令与新增开关的集成验证（docs/33 G6 / G4 / G3 / G7）。
 *
 * 单元测试钉的是算式，这里钉的是「装进真实宿主后仍然成立」：
 * 设置保存必须清洗、开关必须能被读回、带命令的回合必须能跑完不炸。
 */

const home = mkdtempSync(join(tmpdir(), 'aidb-user-commands-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'uc-secret',
  token: 'uc-token',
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
const port = await listenRandom(gateway.server);
const base = `http://127.0.0.1:${port}`;
const executor = new ToolExecutor(gateway.store, gateway.manager, gateway.config, () => gateway.store.getSettings());

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

const api = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(`${base}/api${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer uc-token', ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const host = () => new AgentHost({ store: gateway.store, manager: gateway.manager, executor, config: gateway.config });

test('设置保存会清洗自定义命令', async () => {
  const res = await api('/settings', {
    method: 'PUT',
    body: JSON.stringify({
      commands: [
        { id: 'weekly', name: '周报口径', instruction: '按周汇总', toolGroups: ['sql', 'analysis', 'bogus'], mode: 'ask', enabled: true },
        { id: 'report', name: '抢内置', instruction: 'x' },
        { id: 'BAD ID', name: '非法名', instruction: 'x' },
        { id: 'ops', name: '越权', instruction: 'y', mode: 'full' },
        { id: 'weekly', name: '重复', instruction: 'z' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const commands = res.body.settings.commands;
  assert.deepEqual(commands.map((item: { id: string }) => item.id), ['weekly', 'ops']);
  assert.deepEqual(commands[0].toolGroups, ['sql', 'analysis'], '未知分组被剔除');
  assert.equal(commands[1].mode, undefined, '命令不能声明比会话更宽的权限');
});

test('新增开关可读回，reportMaxSteps 显式清空后回到派生值', async () => {
  const on = await api('/settings', { method: 'PUT', body: JSON.stringify({ agent: { parallelReads: true, approvalPreview: false, reportMaxSteps: 30 } }) });
  assert.equal(on.body.settings.agent.parallelReads, true);
  assert.equal(on.body.settings.agent.approvalPreview, false);
  assert.equal(on.body.settings.agent.reportMaxSteps, 30);
  const off = await api('/settings', { method: 'PUT', body: JSON.stringify({ agent: { reportMaxSteps: null } }) });
  assert.ok(!off.body.settings.agent.reportMaxSteps, '清空后未填＝沿用派生公式');
  // 其它开关不能被这次保存顺带改掉
  assert.equal(off.body.settings.agent.parallelReads, true);
  await api('/settings', { method: 'PUT', body: JSON.stringify({ agent: { parallelReads: false, approvalPreview: true } }) });
});

test('带自定义命令的回合能在真实宿主里跑完', async () => {
  const connection = gateway.store.createConnection({ name: '命令回合', engine: 'sqlite', database: ':memory:' });
  const session = gateway.store.createSession({ title: '命令回合', connectionId: connection.id });
  const events: Array<{ type: string; tool?: string }> = [];
  await host().startTurn(session.id, { text: '/weekly 看看这周订单', connectionId: connection.id }, (event) => events.push(event as { type: string; tool?: string }));
  const errored = events.filter((event) => event.type === 'error');
  assert.deepEqual(errored, [], '命令回合不应以错误收场');
  assert.ok(events.some((event) => event.type === 'done' || event.type === 'turn_usage'), '回合要有收尾事件');
});

test('未知命令按普通提问处理', async () => {
  const connection = gateway.store.createConnection({ name: '未知命令', engine: 'sqlite', database: ':memory:' });
  const session = gateway.store.createSession({ title: '未知命令', connectionId: connection.id });
  const events: string[] = [];
  await host().startTurn(session.id, { text: '/notacommand 说点什么', connectionId: connection.id }, (event) => events.push(event.type));
  assert.ok(events.includes('done') || events.includes('turn_usage'));
});

test('预演开关与只读连接都会关掉预演', async () => {
  const h = host();
  const call = { id: 'c1', name: 'alter_table', args: { table: 't_demo', operations: [{ op: 'add_column', column: { name: 'note', type: 'text' } }] } };
  const schemas = [{ name: 'main', tables: [{ name: 't_demo', type: 'table' as const, columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }], indexes: [] }] }];
  const on = await (h as unknown as { previewForApproval: (c: unknown, conn: unknown, s: unknown, st: unknown) => Promise<{ diff?: string[] }> })
    .previewForApproval(call, { id: 'c1', engine: 'sqlite', database: 'main' }, schemas, gateway.store.getSettings());
  assert.equal(on.diff?.some((line: string) => line === '+ column note TEXT'), true);

  const off = await (h as unknown as { previewForApproval: (c: unknown, conn: unknown, s: unknown, st: unknown) => Promise<unknown> })
    .previewForApproval(call, { id: 'c1', engine: 'sqlite', database: 'main' }, schemas, { ...gateway.store.getSettings(), agent: { ...gateway.store.getSettings().agent, approvalPreview: false } });
  assert.equal(off, undefined, '关掉开关后审批不再打预演查询');

  const readonly = await (h as unknown as { previewForApproval: (c: unknown, conn: unknown, s: unknown, st: unknown) => Promise<unknown> })
    .previewForApproval(call, { id: 'c1', engine: 'sqlite', database: 'main', readonly: true }, schemas, gateway.store.getSettings());
  assert.equal(readonly, undefined, '只读连接不需要预演（写操作早已 deny）');

  const noConnection = await (h as unknown as { previewForApproval: (c: unknown, conn: unknown, s: unknown, st: unknown) => Promise<unknown> })
    .previewForApproval({ ...call, args: { ...call.args, connectionId: 'missing' } }, { id: 'c1', engine: 'sqlite', database: 'main' }, schemas, gateway.store.getSettings());
  assert.equal(noConnection, undefined, '目标连接不存在时不猜');
});
