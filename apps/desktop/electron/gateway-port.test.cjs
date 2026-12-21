const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolveGatewayPort, normalizePort, isExplicitZero, DEFAULT_BRIDGE_PORT } = require('./gateway-port.cjs');

// 端口每次都变会让手机配对地址每次开机重扫，所以默认即固定端口；
// 反向代理要稳定上游靠 AIDB_PORT，进程内重启的 keep 优先级更高。
test('端口优先级：keep > AIDB_PORT > 界面设置 > 默认固定端口', () => {
  assert.deepEqual(resolveGatewayPort(50001, '8787'), { port: 50001, source: 'keep', fallbackOnBusy: false });
  assert.deepEqual(resolveGatewayPort(null, '8787', 40000), { port: 8787, source: 'env', fallbackOnBusy: true });
  assert.deepEqual(resolveGatewayPort(undefined, undefined, 40000), { port: 40000, source: 'settings', fallbackOnBusy: true });
  assert.deepEqual(resolveGatewayPort(), { port: DEFAULT_BRIDGE_PORT, source: 'default', fallbackOnBusy: true });
});

// AIDB_PORT=0 是既有的随机端口逃生口（docs/12 与网关 localPort 都依赖它），不能被默认端口吞掉。
test('AIDB_PORT=0 仍表示随机端口', () => {
  assert.deepEqual(resolveGatewayPort(null, '0'), { port: null, source: 'random', fallbackOnBusy: false });
  assert.deepEqual(resolveGatewayPort(null, 0, 40000), { port: null, source: 'random', fallbackOnBusy: false });
  assert.equal(isExplicitZero('0'), true);
  assert.equal(isExplicitZero(' 0 '), true);
  assert.equal(isExplicitZero(undefined), false);
  assert.equal(isExplicitZero('8787'), false);
});

// 动态/临时端口区（Windows 49152–65534、Linux 32768–60999）会被系统随机分配出去，
// 默认端口必须落在这些区间之外，才不会被别的程序占走。
test('默认固定端口避开动态端口区', () => {
  assert.equal(DEFAULT_BRIDGE_PORT, 28787);
  assert.ok(DEFAULT_BRIDGE_PORT >= 1024 && DEFAULT_BRIDGE_PORT < 32768);
});

test('非法端口（0/负数/超界/非数字/空串）一律忽略', () => {
  for (const bad of [-1, 65536, 'abc', '', ' ', null, undefined, NaN, 3.14]) {
    assert.equal(normalizePort(bad), null);
    assert.equal(resolveGatewayPort(null, bad).port, DEFAULT_BRIDGE_PORT);
  }
  assert.equal(normalizePort('0'), null);
  assert.equal(normalizePort('8787'), 8787);
  assert.equal(normalizePort(1), 1);
  assert.equal(normalizePort(65535), 65535);
});
