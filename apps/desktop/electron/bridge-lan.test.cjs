const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const bridgeLan = require('./bridge-lan.cjs');

// 开关状态决定 spawn 时的 AIDB_HOST：判错一次就把本机网络开放出去了，所以逐条钉住。
function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aidb-bridge-lan-'));
}

test('默认回环：没有配置文件时绝不监听 0.0.0.0', () => {
  const home = tempUserData();
  const resolved = bridgeLan.resolveBridgeHost(home, undefined);
  assert.equal(resolved.mode, bridgeLan.LOOPBACK);
  assert.equal(resolved.host, '127.0.0.1');
  assert.equal(resolved.managed, true);
});

test('打开局域网后解析为通配地址，且状态跨进程持久化', () => {
  const home = tempUserData();
  bridgeLan.writeMode(home, bridgeLan.LAN);
  assert.equal(bridgeLan.readMode(home), bridgeLan.LAN);
  const resolved = bridgeLan.resolveBridgeHost(home, undefined);
  assert.equal(resolved.host, '0.0.0.0');
  assert.equal(resolved.mode, bridgeLan.LAN);
  bridgeLan.writeMode(home, bridgeLan.LOOPBACK);
  assert.equal(bridgeLan.resolveBridgeHost(home, undefined).host, '127.0.0.1');
});

test('配置文件损坏按回环处理，不写临时残留', () => {
  const home = tempUserData();
  fs.writeFileSync(path.join(home, 'bridge-lan.json'), '{ 不是 JSON');
  assert.equal(bridgeLan.readMode(home), bridgeLan.LOOPBACK);
  bridgeLan.writeMode(home, bridgeLan.LAN);
  const stray = fs.readdirSync(home).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(stray, []);
});

test('env 显式给出 AIDB_HOST 时以 env 为准且标记为不可托管', () => {
  const home = tempUserData();
  bridgeLan.writeMode(home, bridgeLan.LAN);
  const resolved = bridgeLan.resolveBridgeHost(home, '10.1.2.3');
  assert.equal(resolved.host, '10.1.2.3');
  assert.equal(resolved.managed, false);
  // 开关状态仍然读得出来，界面才能显示「由 AIDB_HOST 指定」而不是假装能改。
  assert.equal(resolved.mode, bridgeLan.LAN);
  assert.equal(bridgeLan.resolveBridgeHost(home, '   ').managed, true);
});

test('主进程接线：spawn 用解析结果，IPC 只接受主窗口且重启失败要回滚', () => {
  const main = readFileSync(path.join(__dirname, 'main.cjs'), 'utf8');
  assert.match(main, /AIDB_HOST: lan\.host/);
  assert.doesNotMatch(main, /AIDB_HOST: '127\.0\.0\.1'/);
  const setAt = main.indexOf("ipcMain.handle('bridge:set-lan'");
  const block = main.slice(setAt, main.indexOf("ipcMain.handle('update:status'"));
  assert.ok(setAt > 0 && block.includes('event?.sender !== mainWindow.webContents'), '切换绑定必须由主窗口发起');
  const failAt = block.indexOf('BRIDGE_LAN_RESTART_FAILED');
  assert.ok(block.lastIndexOf('writeMode(userData, current.mode)') < failAt, '重启失败要先写回原模式再报错');
  // 端口与令牌沿用上一次：换了端口窗口 origin 守卫会拦同源请求。
  assert.match(main, /startEmbeddedGateway\(\{ port: previous\.port, token: previous\.token \}\)/);
  // 切换结果要把实际 host/port 一起回给界面，否则徽标翻开了、地址还是旧的。
  assert.ok(block.includes('host: next.host') && block.includes('port: gatewayInfo?.port'), 'set-lan 返回缺少实际 host/port');
  // 切换期间界面把徽标置成「重启中」（up=false），所以成功返回必须显式带 up:true 把它落回去，
  // 否则探活都过了、界面还转圈。
  assert.match(block, /ok: true,[\s\S]{0,200}up: true,/);
  const getAt = main.indexOf("ipcMain.handle('bridge:get-lan'");
  const getter = main.slice(getAt, setAt);
  // get-lan 只在探活通过后报地址：换绑定期间报一个连不上的 0.0.0.0，用户扫码必然失败。
  assert.match(getter, /await bridgeListening\(port\)/);
  assert.match(getter, /host: up \? lan\.host : null/);
  assert.match(getter, /const port = gatewayInfo\?\.port \?\? null;/);
  assert.match(getter, /addresses: up \? bridgeLan\.hostAddresses\(\) : \[\]/);
  // 探活用免鉴权的 /api/health，不能去抢占端口：那会吃掉一个连接位，正在跑的查询可能被误伤。
  assert.match(main, /path: '\/api\/health'/);
  assert.doesNotMatch(main, /function bridgeListening[\s\S]{0,400}net\.createServer/);
});
