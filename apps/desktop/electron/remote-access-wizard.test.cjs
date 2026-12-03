const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const wizard = require('./remote-access-wizard.cjs');

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aidb-remote-access-'));
}

test('兼容旧向导配置：文件名与格式不变，已有 publicUrl 继续被读取', () => {
  // 旧版「外网访问向导」写的就是这个文件；升级后不能静默丢用户的已保存地址。
  assert.equal(wizard.CONFIG_FILE, 'remote-access-wizard.json');
  const home = tempUserData();
  fs.writeFileSync(path.join(home, 'remote-access-wizard.json'), JSON.stringify({ publicUrl: 'https://old.example.com' }));
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, 'https://old.example.com');
  assert.equal(wizard.resolvePublicUrl(home, undefined), 'https://old.example.com');
});

test('未配置 / 文件损坏 → publicUrl 为 null，绝不报错', () => {
  const home = tempUserData();
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  fs.writeFileSync(path.join(home, wizard.CONFIG_FILE), '{ 不是 JSON');
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  assert.equal(wizard.resolvePublicUrl(home, undefined), undefined);
});

test('写入后跨进程可读，且 env 优先于持久化', () => {
  const home = tempUserData();
  wizard.writeWizardConfig(home, 'https://www.demo.com');
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, 'https://www.demo.com');
  assert.equal(wizard.resolvePublicUrl(home, undefined), 'https://www.demo.com');
  // env 显式给出时以 env 为准（AIDB_PUBLIC_URL 优先级最高）。
  assert.equal(wizard.readWizardConfig(home, 'https://env.example.com').publicUrl, 'https://env.example.com');
  assert.equal(wizard.resolvePublicUrl(home, 'https://env.example.com'), 'https://env.example.com');
  // 纯空白 env 视为「未指定」：回落到本地持久化的地址。
  assert.equal(wizard.resolvePublicUrl(home, '   '), 'https://www.demo.com');
});

test('清空配置 = 留空恢复自动地址：删除后不再注入 publicUrl', () => {
  const home = tempUserData();
  wizard.writeWizardConfig(home, 'https://www.demo.com');
  assert.equal(wizard.clearWizardConfig(home), true);
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  assert.equal(wizard.resolvePublicUrl(home, undefined), undefined);
  assert.equal(wizard.clearWizardConfig(home), false, '未配置时再清返回 false');
  const stray = fs.readdirSync(home).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(stray, []);
});

test('超长地址拒绝写盘，不留 tmp 残留', () => {
  const home = tempUserData();
  assert.throws(() => wizard.writeWizardConfig(home, 'https://db.example.com/' + 'a'.repeat(3000)), /过长/);
  assert.equal(wizard.readWizardConfig(home, undefined).publicUrl, null);
  const stray = fs.readdirSync(home).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(stray, []);
});

test('地址校验：合法 http(s) 接受；非法 URL 拒绝；非 TLS 公网拒绝（复刻网关 publicUrlOf）', () => {
  assert.equal(wizard.validatePublicUrlPattern('https://www.demo.com').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('https://www.demo.com/bridge').ok, true, '带路径也应接受');
  // 局域网/回环/CGNAT 的 http 合法。
  assert.equal(wizard.validatePublicUrlPattern('http://127.0.0.1:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://localhost:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://192.168.1.5:8787').ok, true);
  assert.equal(wizard.validatePublicUrlPattern('http://100.64.0.3:8787').ok, true);
  // 公网明文 http 会让网关启动失败，必须提前拒绝并给出可读原因。
  const publicHttp = wizard.validatePublicUrlPattern('http://db.example.com');
  assert.equal(publicHttp.ok, false);
  assert.equal(publicHttp.code, 'REMOTE_ACCESS_HTTP_PUBLIC_DENIED');
  assert.equal(wizard.validatePublicUrlPattern('ftp://db.example.com').ok, false);
  assert.equal(wizard.validatePublicUrlPattern('not a url').ok, false);
  assert.equal(wizard.validatePublicUrlPattern('https://user:pass@db.example.com').ok, false);
});

test('向导能力已移除：不再导出试连 / Tailscale 探测', () => {
  assert.equal(wizard.testPublicReachability, undefined);
  assert.equal(wizard.detectTailscaleIp, undefined);
});

test('主进程接线：spawn 注入 AIDB_PUBLIC_URL；仅保留 get/set/clear 且保存不试连', () => {
  const main = readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(main, /AIDB_PUBLIC_URL: remoteAccessWizard\.resolvePublicUrl\(userData, process\.env\.AIDB_PUBLIC_URL\)/);
  assert.match(main, /ipcMain\.handle\('remote-access:get'/, '缺少 remote-access:get');
  assert.match(main, /ipcMain\.handle\('remote-access:set'/, '缺少 remote-access:set');
  assert.match(main, /ipcMain\.handle\('remote-access:clear'/, '缺少 remote-access:clear');
  // 向导专用 IPC 必须被移除。
  assert.doesNotMatch(main, /ipcMain\.handle\('remote-access:test'/);
  assert.doesNotMatch(main, /ipcMain\.handle\('remote-access:tailscale'/);
  const setAt = main.indexOf("ipcMain.handle('remote-access:set'");
  const block = main.slice(setAt, main.indexOf("ipcMain.handle('remote-access:clear'"));
  assert.ok(setAt > 0 && block.includes('event?.sender !== mainWindow.webContents'), '写配置必须由主窗口发起');
  // 保存只做格式校验，不发起连通性探测（反代链路可能从本机测不通）。
  assert.match(block, /validatePublicUrlPattern/);
  assert.doesNotMatch(block, /testPublicReachability|http\.get|https\.get/);
});

test('渲染层接线：自定义地址卡片存在，旧向导 UI 已移除', () => {
  const settings = readFileSync(path.join(__dirname, '..', 'src', 'components', 'SettingsModal.tsx'), 'utf8');
  assert.match(settings, /function CustomServerAddressCard\(/);
  assert.match(settings, /data-testid="custom-server-url-input"/);
  assert.match(settings, /data-testid="custom-server-save-btn"/);
  assert.doesNotMatch(settings, /RemoteAccessGuide|remote-path-tailscale|remote-path-tunnel|cloudflared/);
  const preload = readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8');
  assert.doesNotMatch(preload, /remote-access:test|remote-access:tailscale|tailscale:/);
  assert.match(preload, /remote-access:set/);
});
