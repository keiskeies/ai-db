import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createGateway } from '../src/server';
import { listenRandom } from './helpers';

const TOKEN = 'mcp-device-create-token';

async function startGateway() {
  const home = mkdtempSync(join(tmpdir(), 'aidb-mcp-create-'));
  for (const dir of ['demo', 'exports', 'imports', 'backups', 'attachments']) mkdirSync(join(home, dir), { recursive: true });
  const gateway = await createGateway({
    home, dbPath: join(home, 'aidb.db'), secret: 'mcp-device-create-secret', token: TOKEN,
    demoDir: join(home, 'demo'), exportDir: join(home, 'exports'), importDir: join(home, 'imports'),
    backupDir: join(home, 'backups'), attachmentDir: join(home, 'attachments'),
    staticDir: join(home, 'static-missing'), port: 0, host: '127.0.0.1', production: false,
  });
  const port = await listenRandom(gateway.server);
  const base = 'http://127.0.0.1:' + port;
  const api = async (path: string, init: RequestInit = {}, token = TOKEN) => {
    const response = await fetch(base + '/api' + path, {
      ...init,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(init.headers ?? {}) },
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, any>;
    return { status: response.status, body };
  };
  return { home, gateway, api, base };
}

const g = await startGateway();
after(async () => {
  await g.gateway.close();
  rmSync(g.home, { recursive: true, force: true });
});

test('POST /devices/mcp requires admin main token', async () => {
  const response = await fetch(g.base + '/api/devices/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 401);
});

test('POST /devices/mcp creates a read-only MCP device and returns token once', async () => {
  const created = await g.api('/devices/mcp', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.device?.scope, 'mcp:readonly');
  assert.equal(typeof created.body.token, 'string');
  assert.ok(created.body.token.length >= 32);
  // 令牌可直接通过鉴权中间件访问只读 MCP 桥工具清单
  const tools = await g.api('/agent/tools?for=mcp', {}, created.body.token as string);
  assert.equal(tools.status, 200);
  // 该令牌不能访问 /settings（scope 受限）
  const settings = await g.api('/settings', {}, created.body.token as string);
  assert.equal(settings.status, 403);
  // 库中只存 hash：同 token 可再查到设备
  const devices = await g.api('/devices', {});
  assert.ok(devices.body.devices.some((d: any) => d.id === created.body.device.id && d.scope === 'mcp:readonly'));
});

test('POST /devices/mcp with allowWrite yields mcp:write', async () => {
  const created = await g.api('/devices/mcp', { method: 'POST', body: JSON.stringify({ allowWrite: true }) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.device?.scope, 'mcp:write');
});

test('legacy /pair/mcp endpoints are gone', async () => {
  const start = await g.api('/pair/mcp/start', { method: 'POST', body: '{}' });
  assert.equal(start.status, 404);
  const claim = await g.api('/pair/mcp/claim', { method: 'POST', body: '{}' });
  assert.equal(claim.status, 404);
});

test('features.mcp=false disables POST /devices/mcp', async () => {
  const saved = g.gateway.store.getSettings();
  g.gateway.store.saveSettings({ ...saved, features: { ...saved.features, mcp: false } });
  try {
    const created = await g.api('/devices/mcp', { method: 'POST', body: '{}' });
    assert.equal(created.status, 403);
    assert.equal(created.body.error?.code, 'FEATURE_DISABLED');
  } finally {
    g.gateway.store.saveSettings(saved);
  }
});
