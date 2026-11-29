import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';

const TOKEN = 'cli-scope-test-token';
const home = mkdtempSync(join(tmpdir(), 'aidb-cli-scope-'));
for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
const gateway = await createGateway({
  home,
  dbPath: join(home, 'aidb.db'),
  secret: 'cli-scope-test-secret',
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
const port = (gateway.server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;

after(async () => {
  await gateway.close();
  rmSync(home, { recursive: true, force: true });
});

const api = (path: string, init: RequestInit = {}, token = TOKEN) =>
  fetch(`${base}/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });

/** CLI 专用链路：/pair/cli/start + /pair/cli/claim，scope 由服务端硬编码为 cli:readonly。 */
async function claimCli(): Promise<{ token: string; id: string }> {
  const started = await api('/pair/cli/start', { method: 'POST' });
  const s = (await started.json()) as { code: string };
  const res = await api('/pair/cli/claim', {
    method: 'POST',
    body: JSON.stringify({ code: s.code, deviceName: 'CLI test', platform: 'cli' }),
  });
  const body = (await res.json()) as { token: string; device: { id: string } };
  assert.equal(res.status, 200, JSON.stringify(body));
  return { token: body.token, id: body.device.id };
}

test('cli:readonly 凭据可读连接列表（脱敏）与 schema，但看不到凭据字段', async () => {
  const cli = await claimCli();
  const demo = gateway.store.listConnections().find((item) => item.engine === 'sqlite');
  assert.ok(demo, 'demo 连接应存在');

  const list = await api('/connections', {}, cli.token);
  assert.equal(list.status, 200);
  const listBody = (await list.json()) as { connections: Array<{ id: string; name: string; host?: string; password?: string }> };
  assert.ok(listBody.connections.length >= 1);
  const view = listBody.connections.find((item) => item.id === demo.id);
  assert.ok(view, 'demo 连接应在 CLI 可见列表里');
  assert.equal(view.name, 'Demo · Shop DB');
  assert.equal(view.host, undefined, 'CLI 连接列表不得泄露 host');
  assert.equal(view.password, undefined, 'CLI 连接列表不得泄露 password');

  const schema = await api(`/connections/${demo.id}/schema`, {}, cli.token);
  assert.equal(schema.status, 200);
  const schemaBody = (await schema.json()) as { schemas?: unknown[] };
  assert.ok(Array.isArray(schemaBody.schemas) || Array.isArray((schemaBody as { [k: string]: unknown }).databases ?? (schemaBody as { [k: string]: unknown }).tables));
});

test('cli:readonly 只读查询可用；写 SQL 在中间件被 403 拒绝', async () => {
  const cli = await claimCli();
  const connection = gateway.store.listConnections().find((item) => item.engine === 'sqlite');
  assert.ok(connection);

  const read = await api('/query', {
    method: 'POST',
    body: JSON.stringify({ connectionId: connection.id, sql: 'SELECT COUNT(*) AS n FROM users' }),
  }, cli.token);
  assert.equal(read.status, 200, '只读查询应放行');
  const readBody = (await read.json()) as { batch?: { sets?: unknown[] } };
  assert.ok(readBody.batch?.sets?.length === 1);

  for (const writeSql of ['DELETE FROM users', 'UPDATE users SET name = \'x\'', 'DROP TABLE users', 'CREATE TABLE pwn (id INTEGER)']) {
    const res = await api('/query', {
      method: 'POST',
      body: JSON.stringify({ connectionId: connection.id, sql: writeSql }),
    }, cli.token);
    assert.equal(res.status, 403, writeSql);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'READONLY', writeSql);
  }
});

/** 移动端配对链路：scope=device，只拥有显式授权的连接。 */
async function claimMobile(): Promise<{ token: string; id: string }> {
  const started = await api('/pair/start', { method: 'POST' });
  const s = (await started.json()) as { code: string };
  const res = await api('/pair/claim', {
    method: 'POST',
    body: JSON.stringify({ code: s.code, deviceName: 'mobile test', platform: 'test' }),
  });
  const body = (await res.json()) as { token: string; device: { id: string } };
  assert.equal(res.status, 200, JSON.stringify(body));
  return { token: body.token, id: body.device.id };
}

test('cli:readonly 不能访问未授权接口（settings/agent/devices）；导出下载按 scope 分流', async () => {
  const cli = await claimCli();
  const mobile = await claimMobile();
  const cases: Array<[string, string, RequestInit, number, string?]> = [
    ['GET', '/settings', {}, 403, 'SCOPE_DENIED'],
    ['GET', '/agent/tools', {}, 403, 'SCOPE_DENIED'],
    ['GET', '/devices', {}, 403, 'SCOPE_DENIED'],
    ['GET', '/capabilities', {}, 403, 'SCOPE_DENIED'],
    ['POST', '/agent/sessions', { body: JSON.stringify({ connectionId: 'demo', text: 'hi' }) }, 403, 'SCOPE_DENIED'],
    ['GET', '/export/file?path=users.csv', { headers: { authorization: `Bearer ${mobile.token}` } }, 403, 'SCOPE_DENIED'], // 移动设备令牌默认拒绝导出下载
    ['GET', '/export/file', {}, 400, 'INVALID_INPUT'], // CLI 令牌放行进 handler，由 path 校验兜底
    ['POST', '/tx/begin', { body: JSON.stringify({ connectionId: 'demo', sessionId: 's' }) }, 403, 'SCOPE_DENIED'],
  ];
  for (const [method, path, init, status, code] of cases) {
    const response = await api(path, { ...init, method }, cli.token);
    assert.equal(response.status, status, `${method} ${path} -> ${response.status}`);
    if (code) {
      const body = (await response.json()) as { error?: { code?: string } };
      assert.equal(body.error?.code, code, `${method} ${path}`);
    } else {
      await response.arrayBuffer();
    }
  }
});

test('导出携带写 SQL 时被 403 拒绝；纯读导出放行', async () => {
  const cli = await claimCli();
  const connection = gateway.store.listConnections().find((item) => item.engine === 'sqlite');
  assert.ok(connection);

  const writeExport = await api('/export', {
    method: 'POST',
    body: JSON.stringify({ connectionId: connection.id, sql: 'DELETE FROM users', format: 'csv' }),
  }, cli.token);
  assert.equal(writeExport.status, 403, '导出携带写 SQL 必须拒绝');
  const body = (await writeExport.json()) as { error?: { code?: string } };
  assert.equal(body.error?.code, 'READONLY');

  const readExport = await api('/export', {
    method: 'POST',
    body: JSON.stringify({ connectionId: connection.id, table: 'users', format: 'json' }),
  }, cli.token);
  assert.equal(readExport.status, 200, '按表只读导出应放行');
});

test('吊销 CLI 设备后，下一次调用立即失败', async () => {
  const cli = await claimCli();
  const revoked = await api(`/devices/${cli.id}`, { method: 'DELETE' });
  assert.equal(revoked.status, 204);
  const res = await api('/connections', {}, cli.token);
  assert.equal(res.status, 401);
});

test('CLI 配对在 features.cli=false 时被 403 拒绝', async () => {
  const original = gateway.store.getSettings();
  try {
    gateway.store.saveSettings({ ...original, features: { ...original.features, cli: false } });
    const started = await api('/pair/cli/start', { method: 'POST' });
    assert.equal(started.status, 403);
    const body = (await started.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'FEATURE_DISABLED');
  } finally {
    gateway.store.saveSettings(original);
  }
});
