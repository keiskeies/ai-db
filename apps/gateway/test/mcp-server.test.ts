import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';

const home = mkdtempSync(join(tmpdir(), 'aidb-mcp-server-'));
for (const dir of ['demo', 'exports', 'imports', 'backups']) mkdirSync(join(home, dir), { recursive: true });
const TOKEN = 'mcp-server-token';
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'mcp-server-secret',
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

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

/** 本机一键接入：admin 主令牌直接建受控 scope 的 MCP 设备（不发码、不走码池）。 */
async function createDevice(allowWrite = false) {
  const created = await fetch(`http://127.0.0.1:${port}/api/devices/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(allowWrite ? { allowWrite: true } : {}),
  });
  assert.equal(created.status, 200);
  return (await created.json()) as { token: string; device: { id: string; scope: string } };
}

function credentialFile(name: string, device: { token: string; device: { id: string } }) {
  const file = join(home, name);
  writeFileSync(file, JSON.stringify({
    url: `http://127.0.0.1:${port}`,
    token: device.token,
    deviceId: device.device.id,
    pairedAt: new Date().toISOString(),
  }), { mode: 0o600 });
  return file;
}

function makeClient(child: ReturnType<typeof spawn>) {
  const lines = createInterface({ input: child.stdout! });
  const pending = new Map<number, { resolve: (value: any) => void; timer: NodeJS.Timeout }>();
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      pending.delete(message.id);
      waiter.resolve(message);
    } catch {
      /* ignore non-JSON output */
    }
  });
  return (id: number, method: string, params?: unknown): Promise<any> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 10_000);
      pending.set(id, { resolve, timer });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
}

const SERVE_ENTRY = fileURLToPath(new URL('../../../apps/desktop/electron/mcp/serve-entry.cjs', import.meta.url));

function spawnServer(credFile: string, args: string[] = []) {
  return spawn(process.execPath, [SERVE_ENTRY, ...args], {
    env: { ...process.env, AIDB_MCP_CREDENTIALS: credFile, AIDB_URL: 'http://127.0.0.1:1', AIDB_TOKEN: TOKEN },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

test('stdio MCP server exposes and calls AiDB read tools', async () => {
  const credential = await createDevice();
  assert.equal(credential.device.scope, 'mcp:readonly');
  const restricted = await fetch(`http://127.0.0.1:${port}/api/connections`, {
    headers: { authorization: `Bearer ${credential.token}` },
  });
  assert.equal(restricted.status, 403, 'stdio 必须使用只读设备令牌，不能退回网关主令牌');

  const child = spawnServer(credentialFile('mcp-credentials.json', credential));
  const call = makeClient(child);
  try {
    const init = await call(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'aidb-studio');
    const listed = await call(2, 'tools/list');
    const names = listed.result.tools.map((tool: any) => tool.name);
    assert.ok(names.includes('list_connections'));
    assert.ok(names.includes('inspect_schema'));
    assert.ok(names.includes('run_sql'));
    assert.ok(!names.includes('create_table'));
    assert.ok(!names.includes('mcp_list_servers'));
    assert.ok(!names.includes('mcp_list_tools'));
    assert.ok(!names.includes('mcp_call'));
    const bridged = (await fetch(`http://127.0.0.1:${port}/api/agent/tools?for=mcp`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }).then((response) => response.json())) as { tools: Array<{ name: string }> };
    assert.ok(!bridged.tools.some((tool: any) => ['mcp_list_servers', 'mcp_list_tools', 'mcp_call'].includes(tool.name)));
    const proxyCall = await fetch(`http://127.0.0.1:${port}/api/agent/tools/mcp_call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ args: { server: 'builtin-filesystem', tool: 'read_file', arguments: { path: 'C:/Windows/win.ini' } } }),
    });
    assert.equal(proxyCall.status, 403);
    const called = await call(3, 'tools/call', { name: 'list_connections', arguments: {} });
    assert.equal(called.result.isError, undefined);
    assert.match(called.result.content[0].text, /Demo/);

    // run_sql 只读：SELECT 放行，写 SQL 被网关逐条拒绝（server 包成 isError，进程不崩）。
    const connection = gateway.store.listConnections().find((item) => item.engine === 'sqlite');
    assert.ok(connection);
    const selected = await call(4, 'tools/call', { name: 'run_sql', arguments: { connectionId: connection.id, sql: 'SELECT 1 AS n' } });
    assert.equal(selected.result.isError, undefined, selected.result.content?.[0]?.text);
    const deleted = await call(5, 'tools/call', { name: 'run_sql', arguments: { connectionId: connection.id, sql: 'DELETE FROM users' } });
    assert.equal(deleted.result.isError, true);
    assert.match(deleted.result.content[0].text, /只读|read/i);
  } finally {
    child.kill();
  }
});

test('server never falls back to AIDB_TOKEN when the credential file is missing', async () => {
  const child = spawnServer(join(home, 'absent-credentials.json'));
  let stderr = '';
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  assert.equal(exitCode, 1);
  assert.match(stderr, /设置 → MCP 客户端/);
  assert.doesNotMatch(stderr, /AIDB_TOKEN/);
});

test('mcp:write credential + --allow-write exposes write tools', async () => {
  const credential = await createDevice(true);
  assert.equal(credential.device.scope, 'mcp:write');
  const child = spawnServer(credentialFile('mcp-write-credentials.json', credential), ['--allow-write']);
  const call = makeClient(child);
  try {
    const listed = await call(1, 'tools/list');
    const names = listed.result.tools.map((tool: any) => tool.name);
    assert.ok(names.includes('run_sql'));
    assert.ok(names.includes('create_table'), 'mcp:write 凭据 + --allow-write 应列出受控写工具');
    assert.ok(!names.includes('drop_object'), '破坏性工具即使写 scope 也不列出');
    assert.ok(!names.includes('mcp_call'), '本地 MCP 代理工具永不出现在出站目录');
  } finally {
    child.kill();
  }
});

test('server ignores malformed stdin lines and keeps stdout pure JSON-RPC', async () => {
  const credential = await createDevice();
  const child = spawnServer(credentialFile('mcp-malformed-lines.json', credential));
  // 这里不能用 makeClient：它吞掉非 JSON 行，本用例必须保留每一行 stdout 原件。
  const stdoutLines: string[] = [];
  const pending = new Map<number, (message: any) => void>();
  createInterface({ input: child.stdout! }).on('line', (line) => {
    stdoutLines.push(line);
    let message: any;
    try { message = JSON.parse(line); } catch { return; }
    const waiter = pending.get(message.id);
    if (waiter) { pending.delete(message.id); waiter(message); }
  });
  const call = (id: number, method: string, params?: unknown): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout waiting for ${method}`)); }, 10_000);
    pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    for (const junk of ['null', '42', '"a string"', '{not json}', '', '   ']) child.stdin!.write(`${junk}\n`);
    const init = await call(101, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'aidb-studio');
    const listed = await call(102, 'tools/list');
    assert.ok(Array.isArray(listed.result.tools));
    assert.ok(listed.result.tools.some((tool: any) => tool.name === 'list_connections'));

    await new Promise((resolve) => setTimeout(resolve, 200)); // 让残留输出落盘后再断言
    assert.ok(stdoutLines.length >= 2, 'server 必须在畸形输入后仍然响应');
    for (const line of stdoutLines) {
      assert.doesNotThrow(() => JSON.parse(line), `stdout 混入非 JSON 文本: ${line}`);
      const message = JSON.parse(line);
      assert.equal(message.jsonrpc, '2.0', `stdout 行不是 JSON-RPC: ${line}`);
      assert.ok(message.id === 101 || message.id === 102, `stdout 出现非预期消息: ${line}`);
    }
  } finally {
    child.kill();
  }
});

test('mcp:readonly credential cannot list write tools even with --allow-write', async () => {
  const credential = await createDevice();
  const child = spawnServer(credentialFile('mcp-readonly-write-flag.json', credential), ['--allow-write']);
  const call = makeClient(child);
  try {
    const listed = await call(1, 'tools/list');
    const names = listed.result.tools.map((tool: any) => tool.name);
    assert.ok(!names.includes('create_table'), '只读凭据即使带 --allow-write 也不得列出写工具');
  } finally {
    child.kill();
  }
});
