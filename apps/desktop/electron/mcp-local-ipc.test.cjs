const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = main.indexOf(startMarker);
  const end = main.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `missing source block: ${startMarker}`);
  return main.slice(start, end);
}

// 把 mcp:enable-local / mcp:disable-local 两个 IPC handler 从 main.cjs 抠出来单测：
// 注入假的 app / 凭据模块 / fetch / 窗口（沿用 main-security.test.cjs 的 sourceBetween+vm 技法）。
function loadHandlers({ credentials, gatewayInfo, fetchImpl }) {
  const handlers = {};
  const calls = { cleared: 0, written: [] };
  const webContents = { id: 'win' };
  const context = {
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    app: { getPath: () => '/tmp/userData', isPackaged: false },
    mainWindow: { isDestroyed: () => false, webContents },
    // 与 main.cjs 的 isTrustedRenderer 同义：只接受主窗口主 frame 的请求。
    isTrustedRenderer: (event) => event?.sender === webContents,
    mcpCredentials: {
      readCredentials: () => {
        if (credentials === null) throw new Error('未找到本机 MCP 凭据');
        return credentials;
      },
      writeCredentials: (value) => calls.written.push(value),
      clearCredentials: () => { calls.cleared += 1; },
    },
    gatewayInfo,
    fetch: fetchImpl,
    process: { execPath: 'C:/App/AiDB Studio.exe' },
    resolveMcpEntryPath: () => 'C:/App/resources/electron/mcp/serve-entry.cjs',
    JSON,
    Date,
    Error,
    Promise,
    encodeURIComponent,
    console,
  };
  vm.runInNewContext(`${sourceBetween("ipcMain.handle('mcp:enable-local'", '// 更新：检查')}\n`, context);
  return { handlers, calls, sender: { sender: webContents } };
}

const DEVICE = { url: 'http://127.0.0.1:28787', token: 't', deviceId: 'dev-1', pairedAt: '2026-12-13T00:00:00.000Z', scope: 'mcp:readonly' };
const GATEWAY = { port: 28787, token: 'admin' };

test('disable-local reports failure instead of claiming revoked when the Bridge is not ready', async () => {
  const { handlers, sender } = loadHandlers({ credentials: DEVICE, gatewayInfo: null, fetchImpl: () => { throw new Error('must not fetch'); } });
  const result = await handlers['mcp:disable-local'](sender);
  assert.equal(result.ok, false, 'Bridge 未就绪时不能谎报吊销成功');
});

test('disable-local reports failure when the gateway rejects the revocation', async () => {
  const { handlers, sender } = loadHandlers({ credentials: DEVICE, gatewayInfo: GATEWAY, fetchImpl: async () => ({ ok: false, status: 500 }) });
  const result = await handlers['mcp:disable-local'](sender);
  assert.equal(result.ok, false, 'DELETE 失败必须让调用方知道');
});

test('disable-local clears the local credential after a real revocation', async () => {
  const { handlers, calls, sender } = loadHandlers({ credentials: DEVICE, gatewayInfo: GATEWAY, fetchImpl: async () => ({ ok: true, status: 204 }) });
  const result = await handlers['mcp:disable-local'](sender);
  assert.equal(result.ok, true);
  assert.equal(calls.cleared, 1, '吊销成功后必须移除本机凭据，否则客户端拿着死令牌继续跑');
});

test('disable-local keeps the credential when revocation failed', async () => {
  const { handlers, calls, sender } = loadHandlers({ credentials: DEVICE, gatewayInfo: GATEWAY, fetchImpl: async () => ({ ok: false, status: 500 }) });
  await handlers['mcp:disable-local'](sender);
  assert.equal(calls.cleared, 0, '没吊销成功就不能清本地凭据（凭「设置→设备」兜底吊销仍可用）');
});

test('disable-local refuses a foreign sender', async () => {
  const { handlers, calls } = loadHandlers({ credentials: DEVICE, gatewayInfo: GATEWAY, fetchImpl: async () => ({ ok: true, status: 204 }) });
  const result = await handlers['mcp:disable-local']({ sender: { id: 'other' } });
  assert.equal(result.ok, false);
  assert.equal(calls.cleared, 0);
});

test('disable-local without any local credential is a no-op success', async () => {
  const { handlers, calls, sender } = loadHandlers({ credentials: null, gatewayInfo: GATEWAY, fetchImpl: () => { throw new Error('must not fetch'); } });
  const result = await handlers['mcp:disable-local'](sender);
  assert.equal(result.ok, true, '没有凭据可吊销：本来就是这个状态，不算失败');
  assert.equal(calls.cleared, 0);
});

test('enable-local returns an error code instead of rejecting when the gateway drops mid-call', async () => {
  const { handlers, sender } = loadHandlers({ credentials: null, gatewayInfo: GATEWAY, fetchImpl: async () => { throw new TypeError('fetch failed: ECONNREFUSED'); } });
  const result = await handlers['mcp:enable-local'](sender, { allowWrite: false });
  assert.equal(result.ok, false, '渲染层不该收到裸的 remote method 异常');
});

test('enable-local still yields a run-as-node config on success', async () => {
  const { handlers, calls, sender } = loadHandlers({
    credentials: null,
    gatewayInfo: GATEWAY,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ token: 'tok-1', device: { id: 'dev-9', scope: 'mcp:readonly' } }) }),
  });
  const result = await handlers['mcp:enable-local'](sender, { allowWrite: false });
  assert.equal(result.ok, true);
  const parsed = JSON.parse(result.configJson);
  assert.equal(parsed.mcpServers.aidb.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(parsed.mcpServers.aidb.args, ['C:/App/resources/electron/mcp/serve-entry.cjs']);
  assert.equal(calls.written.length, 1);
});
