const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const wizard = require('./remote-access-wizard.cjs');

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aidb-remote-access-'));
}

test('未配置 / 文件损坏 → publicUrl 为 null，绝不报错', () => {
  const home = tempUserData();
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  fs.writeFileSync(path.join(home, wizard.CONFIG_FILE), '{ 不是 JSON');
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  assert.equal(wizard.resolvePublicUrl(home, undefined), undefined);
});

test('写入后跨进程可读，且 env 优先于持久化', () => {
  const home = tempUserData();
  wizard.writeWizardConfig(home, 'https://db.example.com');
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, 'https://db.example.com');
  assert.equal(wizard.resolvePublicUrl(home, undefined), 'https://db.example.com');
  // env 显式给出时以 env 为准（Docker / 反代 / e2e 都靠它）。
  assert.equal(wizard.readWizardConfig(home, 'https://env.example.com').publicUrl, 'https://env.example.com');
  assert.equal(wizard.resolvePublicUrl(home, 'https://env.example.com'), 'https://env.example.com');
  // 纯空白 env 视为「未指定」：回落到向导持久化的地址。
  assert.equal(wizard.resolvePublicUrl(home, '   '), 'https://db.example.com');
});

test('清空配置 = 可撤销：删除后不再注入 publicUrl', () => {
  const home = tempUserData();
  wizard.writeWizardConfig(home, 'https://db.example.com');
  assert.equal(wizard.clearWizardConfig(home), true);
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  assert.equal(wizard.resolvePublicUrl(home, undefined), undefined);
  assert.equal(wizard.clearWizardConfig(home), false, '未配置时再清返回 false');
  const stray = fs.readdirSync(home).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(stray, []);
});

test('连通性测试：对 /api/health 发真实请求并按状态判定', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200);
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const okResult = await wizard.testPublicReachability(`http://127.0.0.1:${port}`);
    assert.equal(okResult.ok, true);
    const missing = await wizard.testPublicReachability(`http://127.0.0.1:${port}/nope`);
    assert.equal(missing.ok, true, '/api/health 拼接后不应受路径影响');
    assert.equal(missing.status, 200);
  } finally {
    server.close();
  }
  const bad = await wizard.testPublicReachability('not a url');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_URL');
  const badProto = await wizard.testPublicReachability('ftp://example.com');
  assert.equal(badProto.ok, false);
  assert.equal(badProto.code, 'INVALID_PROTOCOL');
});

test('超长地址拒绝写盘，不留 tmp 残留', () => {
  const home = tempUserData();
  assert.throws(() => wizard.writeWizardConfig(home, 'https://db.example.com/' + 'a'.repeat(3000)), /过长/);
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  const stray = fs.readdirSync(home).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(stray, []);
});

test('复刻网关 publicUrlOf：非 TLS 公网拒绝，私网/Tailscale http 允许', () => {
  assert.equal(wizard.validatePublicUrlPattern('https://db.example.com').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://127.0.0.1:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://localhost:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://192.168.1.5:8787').ok, true);
  // Tailscale 的 CGNAT 段 100.64/10 视为私网，http 合法。
  assert.equal(wizard.validatePublicUrlPattern('http://100.64.0.3:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://db.example.com').ok, false);
  assert.equal(wizard.validatePublicUrlPattern('http://db.example.com').code, 'REMOTE_ACCESS_HTTP_PUBLIC_DENIED');
  assert.equal(wizard.validatePublicUrlPattern('ftp://db.example.com').ok, false);
  assert.equal(wizard.validatePublicUrlPattern('not a url').ok, false);
  assert.equal(wizard.validatePublicUrlPattern('https://user:pass@db.example.com').ok, false);
});

test('主进程接线：spawn 注入 AIDB_PUBLIC_URL、IPC 只接主窗口、先写后清可撤销', () => {
  const main = readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(main, /AIDB_PUBLIC_URL: remoteAccessWizard\.resolvePublicUrl\(userData, process\.env\.AIDB_PUBLIC_URL\)/);
  assert.match(main, /ipcMain\.handle\('remote-access:get'/, '缺少 remote-access:get');
  assert.match(main, /ipcMain\.handle\('remote-access:set'/, '缺少 remote-access:set');
  assert.match(main, /ipcMain\.handle\('remote-access:clear'/, '缺少 remote-access:clear');
  const setAt = main.indexOf("ipcMain.handle('remote-access:set'");
  const block = main.slice(setAt, main.indexOf("ipcMain.handle('remote-access:clear'"));
  assert.ok(setAt > 0 && block.includes('event?.sender !== mainWindow.webContents'), '写配置必须由主窗口发起');
});
