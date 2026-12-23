import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGateway } from '../src/server';
import { generateAgentReport } from '../src/commands/reportAgent';
import { ToolExecutor } from '../src/executor';

// 报告 Agent 的查数工具与主 Agent 共用业务上下文守卫：模型点名禁用列时
// 必须在执行层被拦住（COLUMN_DISABLED），查询不到达数据库，也不能把值写进报告。

const home = mkdtempSync(join(tmpdir(), 'aidb-report-guard-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });
const shopPath = join(home, 'shop.sqlite');
const shop = new DatabaseSync(shopPath);
shop.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, amount REAL, salary REAL); INSERT INTO orders VALUES (1, 100, 9000);");
shop.close();

const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'report-guard-secret',
  demoDir: join(home, 'demo'),
  exportDir: join(home, 'exports'),
  importDir: join(home, 'imports'),
  backupDir: join(home, 'backups'),
  staticDir: join(home, 'static-missing'),
  port: 0,
  host: '127.0.0.1',
  production: false,
});

const conn = gateway.store.createConnection({ name: 'Shop', engine: 'sqlite', database: shopPath });
gateway.store.upsertAgentContextEntry({ connectionId: conn.id, database: conn.database, kind: 'column', table: 'orders', column: 'salary', enabled: false });
const executor = new ToolExecutor(gateway.store, gateway.manager, gateway.config, () => gateway.store.getSettings());

let calls = 0;
const requestBodies: string[] = [];
const stub = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    requestBodies.push(body);
    calls += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (calls === 1) {
      const delta = {
        choices: [{
          delta: { tool_calls: [{ index: 0, id: 'call_sql', function: { name: 'run_sql', arguments: JSON.stringify({ connectionId: conn.id, sql: 'SELECT orders.salary FROM orders' }) } }] },
          finish_reason: 'tool_calls',
        }],
      };
      res.write(`data: ${JSON.stringify(delta)}\n\n`);
    } else {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '分析完成。' }, finish_reason: 'stop' }] })}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', () => resolve()));
const stubPort = (stub.address() as any).port;
const settings = gateway.store.getSettings();
gateway.store.saveSettings({
  ...settings,
  agent: { ...settings.agent, provider: 'openai', baseUrl: `http://127.0.0.1:${stubPort}/v1`, model: 'stub-model', apiKey: undefined },
});

after(async () => {
  stub.closeAllConnections();
  await new Promise<void>((resolve) => stub.close(() => resolve()));
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

test('报告生成的点名禁用列被拦，SQL 不到达数据库', async () => {
  const queried: string[] = [];
  const originalQuery = gateway.manager.query.bind(gateway.manager);
  (gateway.manager as any).query = async (id: string, sql: string, opts: any) => {
    queried.push(sql);
    return originalQuery(id, sql, opts);
  };
  try {
    await assert.rejects(
      generateAgentReport(gateway.store, gateway.manager, executor, { sources: [{ connectionId: conn.id }], topic: '本月订单' }),
      (err: any) => err?.code === 'MODEL_REPORT_FAILED',
    );
    assert.ok(calls >= 2, '工具结果回到了模型');
    const messages = (JSON.parse(requestBodies[1] ?? '{}').messages ?? []) as Array<{ role: string; content?: string }>;
    const toolMessage = messages.find((m) => m.role === 'tool');
    assert.ok(toolMessage?.content, '第二轮请求应带回工具结果');
    assert.match(String(toolMessage!.content), /COLUMN_DISABLED/);
    assert.equal(queried.some((sql) => /salary/i.test(sql)), false, '被拦 SQL 不得到达数据库');
    assert.equal(JSON.stringify(messages).includes('9000'), false, '禁用列的值不得回显');
  } finally {
    (gateway.manager as any).query = originalQuery;
  }
});
