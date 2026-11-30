import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runPair, credentialsFromClaim } from '../bin/pair.mjs';

const home = mkdtempSync(join(tmpdir(), 'aidb-mcp-pair-'));
test.after(() => rmSync(home, { recursive: true, force: true }));

/** claim 返回 device。日志/写盘/请求全部抓取。 */
function harness(claimBody, claimStatus = 200, { allowWrite = false } = {}) {
  const answers = ['123456', 'http://127.0.0.1:8787'];
  const logs = [];
  const writes = [];
  const requests = [];
  return {
    logs,
    writes,
    requests,
    io: {
      allowWrite,
      ask: async () => answers.shift() ?? '',
      log: (text) => logs.push(text),
      writeCredentials: (c) => { writes.push(c); return join(home, 'credentials.json'); },
      fetch: async (url, init) => {
        requests.push({ url, init });
        return { ok: claimStatus >= 200 && claimStatus < 300, status: claimStatus, json: async () => claimBody };
      },
    },
  };
}

test('posts to the isolated MCP claim endpoint; claim 后按服务端 scope 落盘', async () => {
  const h = harness({ token: 'T', device: { id: 'd1', name: 'MCP Client', scope: 'mcp:readonly' } });
  const result = await runPair(h.io);
  assert.equal(result.ok, true);
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0].url, /\/api\/pair\/mcp\/claim$/);
  const body = JSON.parse(h.requests[0].init.body);
  assert.equal(body.scope, undefined, 'scope 由服务端硬编码，CLI 不应传');
  assert.equal(body.code, '123456');
  assert.equal(h.writes[0].scope, 'mcp:readonly');
});

test('--allow-write 提示桌面端勾选；claim 返回 mcp:write 时写入写 scope', async () => {
  const h = harness({ token: 'T', device: { id: 'd1', name: 'MCP Client', scope: 'mcp:write' } }, 200, { allowWrite: true });
  const result = await runPair(h.io);
  assert.equal(result.ok, true);
  assert.equal(h.requests.length, 1, 'claim 一次，不额外请求 start');
  assert.match(h.requests[0].url, /\/api\/pair\/mcp\/claim$/);
  assert.equal(h.writes[0].scope, 'mcp:write');
  assert.ok(h.logs.some((l) => l.includes('写模式已启用')));
});

test('--allow-write 但服务端返回只读时，凭据保持只读并给出警告', async () => {
  const h = harness({ token: 'T', device: { id: 'd1', name: 'MCP Client', scope: 'mcp:readonly' } }, 200, { allowWrite: true });
  const result = await runPair(h.io);
  assert.equal(result.ok, true);
  assert.equal(h.writes[0].scope, 'mcp:readonly', '服务端未授予写时凭据必须保持只读');
  assert.ok(h.logs.some((l) => l.includes('未开启写权限')));
});

test('posts a vendor-neutral device identity', async () => {
  const h = harness({ token: 'T', device: { id: 'd1', name: 'MCP Client', scope: 'mcp:readonly' } });
  await runPair(h.io);
  const body = JSON.parse(h.requests[0].init.body);
  assert.equal(body.deviceName, 'MCP Client');
  assert.equal(body.platform, 'mcp-client');
  assert.doesNotMatch(JSON.stringify(body), /Claude|claude/);
});

test('stores the URL the user entered, not the public bridge.url', async () => {
  const h = harness({
    token: 'T',
    device: { id: 'd1', name: 'MCP Client', scope: 'mcp:readonly' },
    bridge: { url: 'https://db.example.com', host: 'db.example.com', port: 443 },
  });
  const result = await runPair(h.io);
  assert.equal(result.ok, true);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].url, 'http://127.0.0.1:8787');
  assert.notEqual(h.writes[0].url, 'https://db.example.com');
});

test('rejects a claim response without a token and writes nothing', async () => {
  const h = harness({ device: { id: 'd1' }, bridge: { url: 'https://db.example.com' } });
  const result = await runPair(h.io);
  assert.equal(result.ok, false);
  assert.equal(h.writes.length, 0);
  assert.ok(h.logs.some((l) => /缺少设备令牌/.test(l)));
});

test('rejects an invalid pairing code', async () => {
  const h = harness({ token: 'T' });
  h.io.ask = async () => 'abc';
  const result = await runPair(h.io);
  assert.equal(result.ok, false);
  assert.equal(h.writes.length, 0);
  assert.ok(h.logs.some((l) => /6 位数字/.test(l)));
});

test('server refuses to fall back to the AIDB_TOKEN master credential when pairing is missing', () => {
  const server = fileURLToPath(new URL('../bin/server.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [server], {
    env: {
      ...process.env,
      AIDB_MCP_CREDENTIALS: join(home, 'missing-credentials.json'),
      AIDB_TOKEN: 'master-token-must-not-be-used',
      AIDB_URL: 'http://127.0.0.1:8787',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /未找到 MCP 配对凭据/);
  assert.match(result.stderr, /aidb-studio pair/);
  assert.doesNotMatch(result.stderr, /master-token-must-not-be-used/);
});

test('credentialsFromClaim keeps deviceId, token and scope', () => {
  const c = credentialsFromClaim('http://local:8787', { token: 'TK', device: { id: 'D', scope: 'mcp:write' } });
  assert.equal(c.token, 'TK');
  assert.equal(c.deviceId, 'D');
  assert.equal(c.scope, 'mcp:write');
  assert.equal(c.url, 'http://local:8787');
  assert.ok(c.pairedAt);
});
